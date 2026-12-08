// The configuration of Editing, read from environment variables, so the same image runs in Compose, on Kubernetes and in the CI.
export type Config = {
  port: number;
  logLevel: string;
  databaseUrl: string;
  kafkaBrokers: string[];
  membershipUrl: string;
  /** How many instances of Editing share the pages, and the ordinal of this one among them. */
  instances: number;
  ordinal: number;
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
  // The base URLs of the instances, as the gateway reads them; unset, Editing runs one instance.
  const instances = env.EDITING_INSTANCES ? env.EDITING_INSTANCES.split(',').length : 1;
  // A StatefulSet names its pods editing-0, editing-1 and so on, and each pod takes its name as its host name.
  const ordinal = instances === 1 ? 0 : Number(/-(\d+)$/.exec(env.HOSTNAME ?? '')?.[1] ?? NaN);
  if (!(ordinal < instances)) throw new Error(`HOSTNAME must end with the ordinal of this instance among the ${instances} of EDITING_INSTANCES, such as editing-0`);
  return {
    // An empty variable counts as unset, as Compose leaves it when it substitutes one that is not set
    port: Number(env.PORT || 8080),
    logLevel: env.LOG_LEVEL || 'info',
    databaseUrl: required('DATABASE_URL'),
    kafkaBrokers: required('KAFKA_BROKERS').split(','),
    membershipUrl: serviceUrl('MEMBERSHIP_URL'),
    instances,
    ordinal,
  };
}
