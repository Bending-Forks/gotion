// The configuration of Editing, read from environment variables, so the same image runs in Compose, on Kubernetes and in the CI.
export type Config = {
  port: number;
  logLevel: string;
  databaseUrl: string;
  kafkaBrokers: string[];
  membershipUrl: string;
};

export function readConfig(env: NodeJS.ProcessEnv): Config {
  const required = (name: string): string => {
    const value = env[name];
    if (!value) throw new Error(`${name} is not set`);
    return value;
  };
  // As the Go services read the URL of another service: http or https, with a host.
  const serviceUrl = (name: string): string => {
    const value = env[name] ?? '';
    // The pattern asks for the // of an authority and no space, control character or backslash, which URL.parse would add or drop; fetch refuses a URL with credentials.
    const url = /^https?:\/\/[^/?#\s\\\p{Cc}][^\s\\\p{Cc}]*$/iu.test(value) ? URL.parse(value) : null;
    if (!url?.hostname || url.username || url.password) throw new Error(`${name} must be an http or https URL, such as http://membership:8080`);
    return value;
  };
  return {
    // An empty variable counts as unset, as Compose leaves it when it substitutes one that is not set
    port: Number(env.PORT || 8080),
    logLevel: env.LOG_LEVEL || 'info',
    databaseUrl: required('DATABASE_URL'),
    kafkaBrokers: required('KAFKA_BROKERS').split(','),
    membershipUrl: serviceUrl('MEMBERSHIP_URL'),
  };
}
