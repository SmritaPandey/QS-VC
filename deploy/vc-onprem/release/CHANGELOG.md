# Changelog

## Unreleased

Changes not yet assigned to a release.

## 0.1.1-pilot — native installer and license-key transition

Build the signed .run and offline .tar.gz from one native systemd payload. The
.run no longer needs Docker or Podman on the customer server. Native
installations can validate licenses from the current or the previous Ed25519
public key during a planned signing-key rotation. Customer VM and internet
deployment acceptance remain required before a production handover.

## 0.1.0-pilot — source candidate

Adds a threat model, crypto posture, deployment instructions, an offline
Compose overlay and dual-signature verification. Image and client UAT remain
UNVERIFIED. Version identifies source tooling. A shipped release must bind
the exact images, OS artifacts, reports and manifests.
