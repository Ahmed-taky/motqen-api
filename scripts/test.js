import http from 'k6/http';
import { check, sleep } from 'k6';

const BASE = 'http://localhost:3002/api/v1/workers';
const SPEC = '11d219f1-bb3b-435f-ad23-ad4ff533ffe8';
const GOV = '3f4fb252-8185-47fa-912b-38a2fc45f7dd';
const LAT = 30.1444,
  LNG = 31.1357;

const variants = {
  base: `specializationId=${SPEC}`,
  rated: `specializationId=${SPEC}&highestRated=true`,
  avail: `specializationId=${SPEC}&availableNow=true`,
  urgent: `specializationId=${SPEC}&acceptsUrgentJobs=true`,
  gov: `specializationId=${SPEC}&governmentId=${GOV}`,
  nearest: `specializationId=${SPEC}&nearest=true&location[latitude]=${LAT}&location[longitude]=${LNG}`,
  deep: `specializationId=${SPEC}`, // الـ page بتتضاف في الـ default function
  all: `specializationId=${SPEC}&governmentId=${GOV}&highestRated=true&availableNow=true&acceptsUrgentJobs=true`,
};

// scenario لكل variant، بيشتغلوا واحد ورا التاني (مش مع بعض)
const scenarios = {};
export function setup() {
  for (let i = 0; i < 20; i++) {
    http.get(`${BASE}?specializationId=${SPEC}`, {
      headers: { 'x-device-fingerprint': 'abc123' },
    });
  }
}

const names = Object.keys(variants);
names.forEach((name, i) => {
  scenarios[name] = {
    executor: 'constant-vus',
    vus: 20,
    duration: '60s',
    startTime: `${i * 62}s`,
    env: { VARIANT: name },
    tags: { variant: name },
  };
});

export const options = {
  scenarios,
  thresholds: Object.fromEntries(
    names.map((n) => [`http_req_duration{variant:${n}}`, ['p(95)<500']])
  ),
};

export default function () {
  const v = __ENV.VARIANT;
  const page = v === 'deep' ? 50 : 1;
  const res = http.get(`${BASE}?${variants[v]}&page=${page}&limit=10`, {
    headers: { 'x-device-fingerprint': 'abc123' },
  });
  check(res, {
    'status is 200': (r) => r.status === 200,
    'has workers': (r) => {
      try {
        return r.json('data.workers').length > 0;
      } catch (e) {
        return false;
      }
    },
  });
  sleep(1);
}
