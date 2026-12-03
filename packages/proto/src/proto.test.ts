import { describe, expect, it } from 'bun:test';
import { CoreV1 } from './index';

describe('generated Protobuf contracts', () => {
  it('round-trips the Core service information response', () => {
    const response = CoreV1.GetServiceInfoResponse.create({
      serviceName: 'forumkit-core',
      version: '0.1.0',
      environment: 'test',
    });
    const encoded = CoreV1.GetServiceInfoResponse.encode(response).finish();
    expect(CoreV1.GetServiceInfoResponse.decode(encoded)).toEqual(response);
  });
});
