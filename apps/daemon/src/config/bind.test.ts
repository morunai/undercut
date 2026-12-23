import { describe, expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import type { networkInterfaces } from "node:os";
import { join } from "node:path";
import { tempDir } from "../testing";
import {
  assertAllowedBindAddress,
  findTailscale,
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
      en0: [iface("192.168.1.5"), iface("100.70.0.1"), iface("fe80::1", false, "IPv6")],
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

  test("findTailscale: PATH first, then the CLI inside Tailscale's app, only for the default name", () => {
    const dir = tempDir();
    const app = join(dir, "Tailscale");
    const empty = join(dir, "empty");
    // Not there (or not executable) yet: no CLI.
    expect(findTailscale("tailscale", app, empty)).toBeUndefined();
    writeFileSync(app, "#!/bin/sh\n");
    chmodSync(app, 0o755);
    expect(findTailscale("tailscale", app, empty)).toBe(app);
    // A name set by CCX_TAILSCALE_BIN never falls back.
    expect(findTailscale(join(dir, "missing"), app, empty)).toBeUndefined();
    // On PATH wins.
    writeFileSync(join(dir, "tailscale"), "#!/bin/sh\n");
    chmodSync(join(dir, "tailscale"), 0o755);
    expect(findTailscale("tailscale", app, dir)).toBe(join(dir, "tailscale"));
  });

  test("C2: the address must be on a utun/tailscale interface and agree with the CLI", async () => {
    const utun = () => ({ utun1: [iface("100.64.1.1")], utun2: [iface("100.64.2.2")] }) as Ifaces;
    // CLI agrees with an interface address → that one.
    expect(await resolveBindAddresses({ tailscale: true, interfaces: utun, cli: async () => "100.64.2.2" })).toEqual([
      "127.0.0.1",
      "100.64.2.2",
    ]);
    // No CLI → first interface address.
    expect(await resolveBindAddresses({ tailscale: true, interfaces: utun, cli: async () => undefined })).toEqual([
      "127.0.0.1",
      "100.64.1.1",
    ]);
    // CLI names an address that is on no Tailscale interface → nothing remote.
    expect(await resolveBindAddresses({ tailscale: true, interfaces: utun, cli: async () => "100.64.9.9" })).toEqual([
      "127.0.0.1",
    ]);
    expect(
      await resolveBindAddresses({ tailscale: true, interfaces: () => ({}), cli: async () => "100.64.9.9" }),
    ).toEqual(["127.0.0.1"]);
    // CGNAT on a LAN / hotspot interface is not Tailscale.
    const cgnat = () => ({ en0: [iface("100.72.3.4")], bridge0: [iface("100.80.0.1")] }) as Ifaces;
    expect(await resolveBindAddresses({ tailscale: true, interfaces: cgnat, cli: async () => "100.72.3.4" })).toEqual([
      "127.0.0.1",
    ]);
  });
});
