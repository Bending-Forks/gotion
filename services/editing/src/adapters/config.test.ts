import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readConfig } from './config.ts';

const required = { DATABASE_URL: 'postgres://editing@db/editing', KAFKA_BROKERS: 'kafka-0:9092,kafka-1:9092', MEMBERSHIP_URL: 'http://membership:8080' };

test('reads the required variables and defaults the others', () => {
  assert.deepEqual(readConfig(required), {
    port: 8080,
    logLevel: 'info',
    databaseUrl: 'postgres://editing@db/editing',
    kafkaBrokers: ['kafka-0:9092', 'kafka-1:9092'],
    membershipUrl: 'http://membership:8080',
  });
});

test('takes an empty optional variable as unset', () => {
  const config = readConfig({ ...required, PORT: '', LOG_LEVEL: '' });
  assert.equal(config.port, 8080);
  assert.equal(config.logLevel, 'info');
});

test('refuses to start without a required variable', () => {
  for (const name of ['DATABASE_URL', 'KAFKA_BROKERS']) {
    assert.throws(() => readConfig({ ...required, [name]: '' }), new RegExp(`${name} is not set`));
  }
});

test('refuses a URL of Membership that is not http or https with a host', () => {
  for (const url of ['', 'membership:8080', 'http:membership', 'http:///membership', 'http://\\membership:8080', 'http://\tmembership:8080', 'https://user:pass@membership', 'http://membership\u001b', 'ftp://membership', 'http://', 'not a url']) {
    assert.throws(() => readConfig({ ...required, MEMBERSHIP_URL: url }), /MEMBERSHIP_URL must be an http or https URL/);
  }
  assert.equal(readConfig({ ...required, MEMBERSHIP_URL: 'https://membership.gotion' }).membershipUrl, 'https://membership.gotion');
});
