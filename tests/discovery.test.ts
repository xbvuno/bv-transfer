import { describe, expect, it } from 'vitest';
import { discoverHosts, MulticastResponder, parseAnnouncement } from '../src/core/discovery.js';
import type { DeviceInfo } from '../src/types.js';

describe('discovery', () => {
  describe('parseAnnouncement', () => {
    it('parses a valid LocalSend v2 JSON announcement', () => {
      const payload = JSON.stringify({
        alias: 'Workstation',
        version: '2.0',
        deviceModel: 'win32',
        deviceType: 'desktop',
        fingerprint: 'abc-123',
        port: 6686,
        protocol: 'http',
        download: true,
        announce: true,
      });

      const parsed = parseAnnouncement(payload);
      expect(parsed).toEqual({
        alias: 'Workstation',
        version: '2.0',
        deviceModel: 'win32',
        deviceType: 'desktop',
        fingerprint: 'abc-123',
        port: 6686,
        protocol: 'http',
        download: true,
        announce: true,
      });
    });

    it('returns null for malformed JSON or missing required fields', () => {
      expect(parseAnnouncement('not-json')).toBeNull();
      expect(parseAnnouncement('{}')).toBeNull();
      expect(
        parseAnnouncement(
          JSON.stringify({
            alias: 'BadPort',
            version: '2.0',
            fingerprint: 'fp1',
            port: 99999,
            protocol: 'http',
          }),
        ),
      ).toBeNull();
      expect(
        parseAnnouncement(
          JSON.stringify({
            alias: 'BadProto',
            version: '2.0',
            fingerprint: 'fp2',
            port: 6686,
            protocol: 'ftp',
          }),
        ),
      ).toBeNull();
    });
  });

  describe('MulticastResponder + discoverHosts', () => {
    it('discovers multiple simultaneous sessions running on the same machine', async () => {
      const testUdpPort = 46686;

      const infoA: DeviceInfo = {
        alias: 'Session-A',
        version: '2.0',
        deviceModel: 'test',
        deviceType: 'desktop',
        fingerprint: 'fp-session-a',
        port: 26686,
        protocol: 'http',
        download: true,
      };

      const infoB: DeviceInfo = {
        alias: 'Session-B',
        version: '2.0',
        deviceModel: 'test',
        deviceType: 'desktop',
        fingerprint: 'fp-session-b',
        port: 26687,
        protocol: 'http',
        download: true,
      };

      const responderA = new MulticastResponder({ info: infoA, multicastPort: testUdpPort });
      const responderB = new MulticastResponder({ info: infoB, multicastPort: testUdpPort });

      await responderA.start();
      await responderB.start();

      try {
        const peers = await discoverHosts({
          timeoutMs: 600,
          multicastPort: testUdpPort,
          enableSubnetFallback: false,
        });

        const discoveredPorts = peers.map((p) => p.port).sort((a, b) => a - b);
        expect(discoveredPorts).toContain(26686);
        expect(discoveredPorts).toContain(26687);

        const peerA = peers.find((p) => p.port === 26686);
        const peerB = peers.find((p) => p.port === 26687);
        expect(peerA?.info.alias).toBe('Session-A');
        expect(peerB?.info.alias).toBe('Session-B');
      } finally {
        await responderA.close();
        await responderB.close();
      }
    });
  });
});
