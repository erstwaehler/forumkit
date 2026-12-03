import { check } from 'k6';
import http from 'k6/http';

const target = __ENV.K6_BASE_URL;
if (!target) {
  throw new Error('Set K6_BASE_URL to an explicit local or authorized test URL.');
}

const match = /^https?:\/\/([^/?#]+)(?:[/?#]|$)/i.exec(target);
if (!match) {
  throw new Error('K6_BASE_URL must be an HTTP(S) URL.');
}
const authority = match[1];
if (authority.includes('@')) {
  throw new Error('K6_BASE_URL must not contain embedded credentials.');
}
const hostname = authority.startsWith('[')
  ? authority.slice(1, authority.indexOf(']'))
  : authority.split(':')[0];
const localHosts = ['localhost', '127.0.0.1', '::1'];
const isLocal =
  localHosts.includes(hostname.toLowerCase()) || hostname.toLowerCase().endsWith('.localhost');
if (!isLocal && __ENV.K6_AUTHORIZED_TARGET !== 'true') {
  throw new Error('Non-local targets require K6_AUTHORIZED_TARGET=true.');
}

export const options = {
  vus: 1,
  iterations: 2,
  thresholds: {
    checks: ['rate==1'],
    http_req_failed: ['rate==0'],
  },
};

export default function () {
  const response = http.get(target, { tags: { name: 'local_status_page' } });
  check(response, {
    'status page returned HTTP 200': (result) => result.status === 200,
  });
}
