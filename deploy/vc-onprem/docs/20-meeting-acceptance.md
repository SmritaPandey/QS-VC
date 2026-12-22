# Verify one workspace across networks

Use the [installation guide](04-installation-guide.md) on an existing customer-managed guest. Record the release version, test time, network, client build and result for each check. Keep tokens, passwords and guest URLs out of support logs.

## Choose the route before installing

* **Private only.** Use a stable assigned server IP or private DNS name with a matching trusted certificate. Users outside the LAN need a routed VPN or MPLS connection. Never send localhost to another device.
* **LAN and internet.** Choose the public profile and one organisation-owned HTTPS name, for example `https://meet.example.org`. Use the same port on both routes. Internal DNS points to the private gateway and external DNS to the approved perimeter gateway. Both must serve the same QS-VC instance, certificate identity, API and WebSocket paths. Restrict administration to approved management networks. Check the approved SFU media addresses, NAT and TURN relay reachability from both sides. An HTTPS proxy alone cannot carry all meeting traffic.
* **Replacing PeopleLink.** IT can reassign its IP after releasing the previous assignment, checking for conflicts and updating routing, DNS and TLS. Disconnecting a cable does not assign the address. Keep the old configuration for rollback. If both services remain active, reserve independent addresses or non-conflicting ports for every listener. Use the QS-VC workspace in the desktop client. Register room devices through the [configured gateway](19-polycom-mpls-setup.md).

## Acceptance record

1. Run `sudo qsvc doctor` after guided setup. Check that the configured and live invitation addresses agree. On a failed upgrade retain the database backup, setup checkpoint and log. Investigate differences between the schema and migration ledger before retrying. Never fabricate ledger entries.
2. After an approved reboot, repeat doctor and verify first-admin sign-in from the Windows ZIP. Repeat on the supported macOS and Linux clients. Check HTTPS trust without accepting a browser warning.
3. Create a test meeting. Copy the normal link from the host and verify its hostname and port on both routes. For anonymous attendees use **Guest Link**. Open it in a clean browser. Expect preview, then host admission. Check that an expired, spent or wrong-room credential cannot start a new session. Use separate fresh links for separate guests.
4. With one participant on LAN and the other outside the LAN, test both directions. Speak and confirm intelligible audio, move in front of each camera, share a changing tab and then an entire screen, switch apps, stop sharing and verify camera recovery. Repeat over VPN. Record interruption and reconnection behaviour during an approved MPLS-to-internet failover through the SHQ firewall.
5. From a test workstation with repository dependencies and trusted Chrome, inject QSVC_URL, QSVC_SMOKE_TOKEN (short-lived test host session) and QSVC_SMOKE_GUEST_URL (fresh guest link) through the test runner. Run `node scripts/media-smoke.mjs` from the repository root. This consumes the link and uses two browsers on that workstation with synthetic media. Repeat from each network. Physical devices and a simultaneous cross-network call still require step 4.
6. Verify SIP and H.323 dialling, two-way media and presentation with a physical Poly endpoint. A router ping only tests ICMP. Validate each imported room's protocol and address with its owner. Exclude credentials from directory imports.

## Evidence limits

The Rocky recovery guide informed the boot and client checks. The InstaVC Pro deck and PeopleLink directory export describe comparison workflows. Neither proves interoperability. For the supplied VC Compliance PDF, track §26.1.1.4 fallback, §26.2.4 security, the 300-participant requirement and 1,500/100 Full HD licensing requirements separately in the [control matrix](15-compliance-control-matrix.md). Obtain witnessed capacity, security and mixed-protocol results. Native iOS and Android apps remain an explicit scope exception requiring tender review.
