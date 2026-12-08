// 0048–0052: office hold buffer override, time-conflict trigger, staff grants.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDb, asRole } from './harness.mjs';

let db, f;
const staffId = '00000000-0000-4000-8000-0000000000aa';
const q = (sql, p) => db.pool.query(sql, p).then((r) => r.rows);
const one = (sql, p) => q(sql, p).then((r) => r[0]);

before(async () => {
  db = await createTestDb();
  const cls = await one(
    `insert into vehicle_classes (key, name, max_passengers, max_luggage, buffer_minutes)
     values ('van', 'Van', 7, 7, 30) returning id`,
  );
  const v1 = await one(`insert into vehicles (class_id, label) values ($1, 'VAN-1') returning id`, [cls.id]);
  const a = await one(`insert into zones (code, name) values ('a', 'A') returning id`);
  const b = await one(`insert into zones (code, name) values ('b', 'B') returning id`);
  // conflict_overridden_by references auth.users — staff alone is not enough.
  await q(`insert into auth.users (id, email) values ($1, 'office@example.com')`, [staffId]);
  await q(`insert into staff (user_id, email) values ($1, 'office@example.com')`, [staffId]);
  f = { classId: cls.id, v1: v1.id, a: a.id, b: b.id };
});
after(async () => db && db.drop());

function booking(o = {}) {
  const buf = o._buffer ?? 30;
  const { _buffer: _ignored, ...rest } = o;
  const b = {
    booking_type: 'transfer',
    class_id: f.classId,
    from_zone_id: f.a,
    to_zone_id: f.b,
    pickup_address: 'x',
    dropoff_address: 'y',
    pickup_at: '2026-12-10T10:00:00+02:00',
    duration_minutes: 45,
    passengers: 2,
    customer_name: 'C',
    customer_email: 'c@example.com',
    customer_phone: '+30',
    base_price_cents: 9000,
    price_cents: 9000,
    status: 'confirmed',
    ...rest,
  };
  const cols = Object.keys(b);
  const vals = Object.values(b);
  const pickupIdx = cols.indexOf('pickup_at') + 1;
  const durIdx = cols.indexOf('duration_minutes') + 1;
  return one(
    `insert into bookings (${cols.join(',')}, blocked_range)
     values (${cols.map((_, i) => '$' + (i + 1)).join(',')},
             blocked_range_for($${pickupIdx}::timestamptz, $${durIdx}::int, ${buf}))
     returning *`,
    vals,
  );
}

test('0048 create_office_hold: optional buffer 0 shrinks blocked_range vs class buffer', async () => {
  const withBuf = (
    await q(
      `select lower(blocked_range) as lo, upper(blocked_range) as hi
         from create_office_hold('van', '2026-12-11T10:00:00+02:00', 45, $1, 30)`,
      [staffId],
    )
  )[0];
  const tight = (
    await q(
      `select lower(blocked_range) as lo, upper(blocked_range) as hi
         from create_office_hold('van', '2026-12-11T12:00:00+02:00', 45, $1, 30, 0)`,
      [staffId],
    )
  )[0];
  const withMs = new Date(withBuf.hi) - new Date(withBuf.lo);
  const tightMs = new Date(tight.hi) - new Date(tight.lo);
  assert.equal(withMs, (45 + 2 * 30) * 60_000);
  assert.equal(tightMs, 45 * 60_000);
});

test('0050 overlap without override raises 23P01 vehicle_overlap; audited override allows it', async () => {
  const first = await booking({
    vehicle_id: f.v1,
    status: 'assigned',
    pickup_at: '2026-12-12T10:00:00+02:00',
  });
  assert.ok(first.id);

  await assert.rejects(
    booking({
      vehicle_id: f.v1,
      status: 'assigned',
      pickup_at: '2026-12-12T10:15:00+02:00',
    }),
    (e) => e.code === '23P01' && /vehicle_overlap/.test(e.message),
  );

  const overridden = await booking({
    vehicle_id: f.v1,
    status: 'assigned',
    pickup_at: '2026-12-12T10:20:00+02:00',
    overridden_conflict: true,
    conflict_overridden_by: staffId,
    conflict_overridden_at: new Date().toISOString(),
  });
  assert.equal(overridden.overridden_conflict, true);
  assert.equal(overridden.conflict_overridden_by, staffId);
});

test('0050 audit CHECK: override flag needs by+at; bare flag refused', async () => {
  await assert.rejects(
    booking({
      pickup_at: '2026-12-13T10:00:00+02:00',
      overridden_conflict: true,
    }),
    (e) => e.code === '23514',
  );
});

test('0051–0052 staff may update override audit + detail columns; still cannot touch price_cents or customer_email', async () => {
  const row = await booking({ pickup_at: '2026-12-14T10:00:00+02:00' });
  await asRole(db.pool, 'authenticated', staffId, async (c) => {
    await c.query(
      `update bookings set
         overridden_conflict = true,
         conflict_overridden_by = $2,
         conflict_overridden_at = now(),
         customer_name = 'Edited',
         customer_phone = '+311',
         flight_number = 'A3 100',
         blocked_range = blocked_range_for(pickup_at, duration_minutes, 0)
       where id = $1`,
      [row.id, staffId],
    );
    const got = (
      await c.query(
        `select overridden_conflict, customer_name, customer_phone, flight_number from bookings where id = $1`,
        [row.id],
      )
    ).rows[0];
    assert.equal(got.overridden_conflict, true);
    assert.equal(got.customer_name, 'Edited');
    assert.equal(got.customer_phone, '+311');
    assert.equal(got.flight_number, 'A3 100');
  });
  await asRole(db.pool, 'authenticated', staffId, async (c) => {
    await assert.rejects(
      c.query(`update bookings set price_cents = 1 where id = $1`, [row.id]),
      (e) => e.code === '42501',
    );
  });
  await asRole(db.pool, 'authenticated', staffId, async (c) => {
    await assert.rejects(
      c.query(`update bookings set customer_email = 'x@y.z' where id = $1`, [row.id]),
      (e) => e.code === '42501',
    );
  });
});
