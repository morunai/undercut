import { describe, expect, test } from "bun:test";
import type { networkInterfaces } from "node:os";
import {
  assertAllowedBindAddress,
  isAllowedBindAddress,
  isTailscaleIPv4,
  resolveBindAddresses,
  tailscaleFromInterfaces,
} from "./bind";

type Ifaces = ReturnType<typeof networkInterfaces>;

const iface = (address: string, internal = false, family: "IPv4" | "IPv6" = "IPv4") => ({
  address,
  netmask: "255.192.0.0",
  family,
  mac: "00:00:00:00:00:00",
  internal,
  cidr: null,
});

describe("bind addresses", () => {
  test("isTailscaleIPv4 matches exactly 100.64.0.0/10", () => {
    for (const ip of ["100.64.0.0", "100.100.1.2", "100.127.255.255"]) expect(isTailscaleIPv4(ip)).toBe(true);
    for (const ip of ["100.63.255.255", "100.128.0.0", "10.0.0.1", "100.64.0", "100.64.0.256", "::1", "", "1.2.3.4x"]) {
      expect(isTailscaleIPv4(ip)).toBe(false);
    }
  });

  test("only loopback and tailscale are allowed; wildcards never", () => {
    expect(isAllowedBindAddress("127.0.0.1")).toBe(true);
    expect(isAllowedBindAddress("100.101.102.103")).toBe(true);
    for (const ip of ["0.0.0.0", "::", "::1", "192.168.1.10", "localhost"]) {
      expect(isAllowedBindAddress(ip)).toBe(false);
      expect(() => assertAllowedBindAddress(ip)).toThrow(/refusing to bind/);
    }
  });

  test("tailscaleFromInterfaces ignores internal, IPv6 and non-CGNAT addresses", () => {
    const ifaces: Ifaces = {
      lo0: [iface("127.0.0.1", true)],
      en0: [iface("192.168.1.5"), iface("fe80::1", false, "IPv6")],
      utun4: [iface("100.90.1.2"), iface("fd7a:115c:a1e0::1", false, "IPv6")],
    } as Ifaces;
    expect(tailscaleFromInterfaces(ifaces)).toEqual(["100.90.1.2"]);
  });

  test("resolveBindAddresses: localhost only when tailscale disabled or absent", async () => {
    const neverCli = async () => {
      throw new Error("cli must not run");
    };
    expect(await resolveBindAddresses({ tailscale: false, cli: neverCli })).toEqual(["127.0.0.1"]);
    expect(await resolveBindAddresses({ tailscale: true, interfaces: () => ({}), cli: async () => undefined })).toEqual(
      ["127.0.0.1"],
    );
  });

  test("resolveBindAddresses prefers interfaces, falls back to the CLI, validates CLI output", async () => {
    const fromIface = await resolveBindAddresses({
      tailscale: true,
      interfaces: () => ({ utun1: [iface("100.64.1.1")] }) as Ifaces,
      cli: async () => "100.64.9.9",
    });
    expect(fromIface).toEqual(["127.0.0.1", "100.64.1.1"]);
    const fromCli = await resolveBindAddresses({
      tailscale: true,
      interfaces: () => ({}),
      cli: async () => "100.64.9.9",
    });
    expect(fromCli).toEqual(["127.0.0.1", "100.64.9.9"]);
    const bogus = await resolveBindAddresses({ tailscale: true, interfaces: () => ({}), cli: async () => "0.0.0.0" });
    expect(bogus).toEqual(["127.0.0.1"]);
  });
});
