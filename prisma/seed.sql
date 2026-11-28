-- =====================================================================
-- Seed: 100,000 approved workers  (TEST PROJECT ONLY, NOT PRODUCTION)
-- يستخدم الـ governments / cities / specializations الموجودة عندك فعلاً.
-- كل المستخدمين المضافين phoneNumber بتاعهم يبدأ بـ 'seed-' عشان نمسحهم بسهولة.
-- غيّر الرقم هنا لو عايز حجم تاني:
-- =====================================================================

-- 0) تأكد إن في بيانات مرجعية
SELECT
  (SELECT count(*) FROM governments)        AS governments,
  (SELECT count(*) FROM cities)             AS cities,
  (SELECT count(*) FROM specializations)    AS specializations,
  (SELECT count(*) FROM sub_specializations) AS sub_specs;
-- لو أي رقم = 0 وقف هنا وقولي.

-- 1) جداول مؤقتة مرقّمة للاختيار العشوائي
CREATE TEMP TABLE t_cities AS
SELECT id, "governmentId", lat, long,
       row_number() OVER (ORDER BY id) AS rn
FROM cities;

CREATE TEMP TABLE t_subs AS
SELECT id, "mainSpecializationId",
       row_number() OVER (ORDER BY id) AS rn
FROM sub_specializations;

CREATE TEMP TABLE t_workers AS
SELECT
  i,
  gen_random_uuid()::text AS user_id,
  gen_random_uuid()::text AS wp_id,
  (floor(random() * (SELECT count(*) FROM t_cities)) + 1)::int AS city_rn,
  (floor(random() * (SELECT count(*) FROM t_subs)) + 1)::int   AS sub_rn,
  (floor(random() * (SELECT count(*) FROM t_subs)) + 1)::int   AS sub2_rn
FROM generate_series(1, 100000) AS i;

-- 2) users
INSERT INTO users
  (id, "phoneNumber", "firstName", "lastName", "middleName", status,
   "isOnline", "createdAt", "updatedAt")
SELECT
  user_id,
  'seed-' || i,
  'Worker' || i,
  'Seed',
  'Test',
  'ACTIVE',
  random() < 0.3,
  now() - (random() * interval '365 days'),
  now()
FROM t_workers;

-- 3) worker_profiles
INSERT INTO worker_profiles
  (id, "userId", "experienceYears", "isInTeam", "acceptsUrgentJobs",
   bio, "createdAt", "updatedAt", rate, "ratingCount", "completedJobsCount")
SELECT
  wp_id,
  user_id,
  (random() * 20)::int,
  random() < 0.2,
  random() < 0.4,
  'seed bio',
  now() - (random() * interval '365 days'),
  now(),
  CASE WHEN random() < 0.15 THEN -1.0
       ELSE round((1 + random() * 4)::numeric, 1)::float END,
  (random() * 300)::int,
  (random() * 500)::int
FROM t_workers;

-- 4) verifications (APPROVED، لأن الـ endpoint بيرجّع approved بس)
INSERT INTO verifications
  (id, "workerProfileId", "idWithPersonalImageUrl", "idDocumentUrl",
   status, "createdAt", "updatedAt")
SELECT
  gen_random_uuid()::text, wp_id, 'seed.jpg', 'seed.jpg',
  'APPROVED', now(), now()
FROM t_workers;

-- 5) locations (نقطة قريبة من المدينة + jitter حوالي 10 كم)
INSERT INTO locations
  (id, "userId", "governmentId", "cityId", address, "isMain", "isHidden",
   "pointGeography", "createdAt", "updatedAt")
SELECT
  gen_random_uuid()::text,
  w.user_id,
  c."governmentId",
  c.id,
  'seed address ' || w.i,
  true,
  false,
  ST_SetSRID(ST_MakePoint(
      c.long + (random() - 0.5) * 0.2,
      c.lat  + (random() - 0.5) * 0.2), 4326)::geography,
  now(), now()
FROM t_workers w
JOIN t_cities c ON c.rn = w.city_rn;

-- 6) chosen_specializations: تخصص أساسي لكل worker
INSERT INTO chosen_specializations
  ("workerProfileId", "specializationId", "subSpecializationId",
   "createdAt", "updatedAt")
SELECT w.wp_id, s."mainSpecializationId", s.id, now(), now()
FROM t_workers w
JOIN t_subs s ON s.rn = w.sub_rn;

--    تخصص تاني لـ 30% من الـ workers
INSERT INTO chosen_specializations
  ("workerProfileId", "specializationId", "subSpecializationId",
   "createdAt", "updatedAt")
SELECT w.wp_id, s."mainSpecializationId", s.id, now(), now()
FROM t_workers w
JOIN t_subs s ON s.rn = w.sub2_rn
WHERE random() < 0.3
ON CONFLICT DO NOTHING;

-- 7) worker_availability: كل worker شغال حوالي 5 أيام
INSERT INTO worker_availability
  (id, "workerProfileId", day, "startTime", "endTime")
SELECT
  gen_random_uuid()::text,
  w.wp_id,
  d::"Day",
  CASE WHEN random() < 0.5 THEN '08:00' ELSE '10:00' END,
  CASE WHEN random() < 0.5 THEN '17:00' ELSE '22:00' END
FROM t_workers w
CROSS JOIN unnest(ARRAY['SUNDAY','MONDAY','TUESDAY','WEDNESDAY',
                        'THURSDAY','FRIDAY','SATURDAY']) AS d
WHERE random() < 0.7;

-- 8) محافظات العمل (الجدول الوسيط الضمني لـ Prisma)
--    A = Government، B = WorkerProfile
INSERT INTO "_GovernmentToWorkerProfile" ("A", "B")
SELECT c."governmentId", w.wp_id
FROM t_workers w
JOIN t_cities c ON c.rn = w.city_rn
ON CONFLICT DO NOTHING;

-- 9) حدّث إحصائيات الـ planner (مهم جداً قبل القياس)
ANALYZE users;
ANALYZE worker_profiles;
ANALYZE locations;
ANALYZE chosen_specializations;
ANALYZE worker_availability;
ANALYZE verifications;

-- 10) تحقق
SELECT
  (SELECT count(*) FROM worker_profiles)        AS workers,
  (SELECT count(*) FROM locations)              AS locations,
  (SELECT count(*) FROM chosen_specializations) AS chosen_specs,
  (SELECT count(*) FROM worker_availability)    AS availability;

-- =====================================================================
-- تنظيف (شغّله لما تخلّص): بيمسح كل اللي اتضاف، والـ cascade بيمسح الباقي
-- =====================================================================
-- DELETE FROM users WHERE "phoneNumber" LIKE 'seed-%';