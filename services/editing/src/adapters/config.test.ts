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
    instances: 1,
    ordinal: 0,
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

const two = { ...required, EDITING_INSTANCES: 'http://editing-0.editing:8080,http://editing-1.editing:8080' };

test('counts the instances in EDITING_INSTANCES, as the gateway does, and takes the ordinal of this one from the end of its host name, as a StatefulSet names its pods', () => {
  const { instances, ordinal } = readConfig({ ...two, HOSTNAME: 'editing-1' });
  assert.deepEqual({ instances, ordinal }, { instances: 2, ordinal: 1 });
  assert.equal(readConfig({ ...required, EDITING_INSTANCES: '', HOSTNAME: '4f3c2a1b9d8e' }).instances, 1);
});

test('refuses more than one instance without the ordinal of this one among them', () => {
  for (const HOSTNAME of [undefined, '', 'editing', 'editing-2', '4f3c2a1b9d8e']) {
    assert.throws(() => readConfig({ ...two, HOSTNAME }), /HOSTNAME must end with the ordinal of this instance/);
  }
});
