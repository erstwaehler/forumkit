import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';

/**
 * TEST-ONLY stand-in for the `aws` CLI, driven by a scenario file. It lets the
 * observability adapter run end to end offline. It never talks to a network.
 *
 *   FAKE_AWS_SCENARIO  path to a JSON scenario (see adapters/o11y.test.ts)
 *   FAKE_AWS_LOG       path; one line per call: "<service> <command> [detail]"
 *
 * Invocation results are consumed in order; the last one repeats.
 */
interface Scenario {
  instances: { InstanceId: string; State: { Name: string }; LaunchTime?: string }[];
  volumes: {
    VolumeId: string;
    Tags?: { Key: string; Value: string }[];
    Attachments?: { AttachTime?: string }[];
  }[];
  manifests: Record<string, string>;
  headSize?: number;
  invocations: {
    Status: string;
    ResponseCode?: number;
    StandardOutputContent?: string;
    StandardErrorContent?: string;
  }[];
  sendFailures?: number;
  cursor?: number;
}

const path = process.env['FAKE_AWS_SCENARIO'] ?? '';
const log = process.env['FAKE_AWS_LOG'] ?? '';
const scenario = JSON.parse(readFileSync(path, 'utf8')) as Scenario;
const save = () => writeFileSync(path, JSON.stringify(scenario));
const [service = '', command = '', ...rest] = process.argv.slice(2);
const flag = (name: string) => {
  const i = rest.indexOf(name);
  return i === -1 ? undefined : rest[i + 1];
};
const record = (detail = '') =>
  log && appendFileSync(log, `${`${service} ${command} ${detail}`.trimEnd()}\n`);
const out = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);

switch (`${service} ${command}`) {
  case 'ec2 describe-instances':
    record();
    out({ Reservations: scenario.instances.length ? [{ Instances: scenario.instances }] : [] });
    break;
  case 'ec2 describe-volumes':
    record();
    out({ Volumes: scenario.volumes });
    break;
  case 's3api list-object-versions':
    record();
    out({});
    break;
  case 's3api list-objects-v2':
    record();
    out({
      Contents: Object.keys(scenario.manifests).map((Key, i) => ({
        Key,
        LastModified: `2026-12-19T10:0${i}:00.000Z`,
      })),
    });
    break;
  case 's3api get-object': {
    const key = flag('--key') ?? '';
    record(key);
    const body = scenario.manifests[key];
    if (body === undefined) {
      process.stderr.write('NoSuchKey\n');
      process.exit(254);
    }
    writeFileSync(rest.at(-1) as string, body as string);
    out({});
    break;
  }
  case 's3api head-object':
    record();
    out({ VersionId: flag('--version-id'), ContentLength: scenario.headSize ?? 10 });
    break;
  case 'ssm send-command':
    record(flag('--parameters') ?? '');
    if ((scenario.sendFailures ?? 0) > 0) {
      scenario.sendFailures = (scenario.sendFailures ?? 0) - 1;
      save();
      process.stderr.write('Could not connect to the endpoint URL\n');
      process.exit(255);
    }
    out({ Command: { CommandId: 'cmd-1' } });
    break;
  case 'ssm get-command-invocation': {
    record();
    const index = Math.min(scenario.cursor ?? 0, scenario.invocations.length - 1);
    scenario.cursor = (scenario.cursor ?? 0) + 1;
    save();
    out(scenario.invocations[index]);
    break;
  }
  default:
    process.stderr.write(`fake aws: unsupported ${service} ${command}\n`);
    process.exit(2);
}
