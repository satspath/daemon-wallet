# Local DNSSEC capacity rehearsal

Run from this directory with Docker on Linux.

```sh
docker build -t satspath-dns-lab:local .
./lab.sh
```

The image build downloads Ubuntu packages. The rehearsal has no external network, published ports, permanent keys or real payment addresses. It creates a signed parent under `.test` and four child zones under that parent. BIND verifies each complete signed file. Python checks DS and DNSKEY starting at the local parent, checks signed NXDOMAIN (including wildcard denial) and NODATA, then compares the first, middle and last TXT response of every child over both UDP and TCP. The temporary authority has recursion disabled. The container exits after verification and discards the signing keys and zone files.

With 10,000 names per domain and two TXT records per name, this measures signing, zone loading and sample resolution. It does not estimate concurrent registrations, payment throughput, latency of public recursive resolvers, or the maximum capacity of the host.

## Production prerequisites

- Keep web, mail, NIP-05 and LNURL endpoints in the current parent zone. Inventory `user._bitcoin-payment.{host}`, `user._bitcoin-payment.btc.{host}` and `user._bitcoin-payment.ark.{host}` separately for the root and daemon hosts. Confirm the parent provider supports NS and DS at each exact label. Keep the original DNSSEC chain intact during staging.
- Provision independent authoritative servers and persistent, protected signing keys. Enable ongoing resigning, monitor signature expiry, zone serials and transfers, and rehearse restore and rollover. Use authenticated replication. Keep update interfaces private. The lab image is disposable.
- Adapt both the registration and the wallet transfer publisher. They currently use Cloudflare record operations. Persist revisions and reconcile both zones after interrupted updates before reporting success. The two zone changes do not propagate atomically. Preserve the Nostr identity and current destination until the change is confirmed.
- Test on a disposable signed delegation from the public root with both wallet DNS providers, mobile relay fallback, stale proofs, negative answers and a secondary failover. Rehearse rollback. The local parent in the lab cannot validate this path.
- Export all existing records and alias routes, including legacy entries. Freeze mutations during the final reconciliation. Compare every destination and signed answer on both servers before delegating. Monitor cached data and negative TTLs through the change. Do not remove old data or revoke keys while cached delegations or DS records can still be used. See the rehearsal and rollback checklist below.

### Read-only inventory

Run `python3 snapshot.py /absolute/private/path/new-directory` with Python 3.10+ and curl. Use a fresh directory outside this repository. Compare `SHA256SUMS` with a second export after stopping changes. Each .inc is a TXT-only fragment with relative names and the existing service TTL of 300 seconds. Never commit the output. Validate the fragments with the correct origin, SOA and NS in isolation.

The script requires authenticated-data answers over HTTPS from Google and Cloudflare, matching TXT content and Ark digests, and an unchanged directory. This preflight relies on the validators' AD flags. It does not replace local chain verification by the wallet. It cannot discover records absent from the public alias directory, and does not export Lightning callbacks, Nostr keys, private storage or pending changes. Reconcile against a provider export and back up the independent application state before any cutover.

## Simulated failover and publication

Build the same Docker image as above and run `NODE_BIN=/absolute/path/to/node ./failover.sh` on Linux with GNU tar and a standalone Node 22+ binary. The container uses two BIND processes with different data directories, signing on the primary, TSIG-authenticated updates, a separate TSIG key for zone replication, and loopback ports 1053 and 2053. No ports are published. All addresses, keys and zones in this test are ephemeral fixtures.

The primary starts with 2,000 synthetic aliases on each host, two TXT per alias, and a separate split Ark fixture on the root host. The test invokes the JS publisher and Python backend over a local pipe, confirms replicated creations, duplicate retries, conflicts and transfers, then stops the primary. The client retries reads on the secondary and validates all 8,000 seeded TXT values and signatures while the primary is down. It checks the monitoring output during the outage and after recovery. Writes must fail while the primary is down. After restart, the SOA serials and TXT answers must converge. The client pins the initial lab DNSKEY sets. This checks signed authoritative responses, not public recursive resolver failover or the public DS chain. Both instances share one machine and cannot survive its loss.

### Private Worker integration

The private Worker branch already includes the hosted publisher. The legacy publisher.patch is only for older baselines. Keep the private modules and their public lab counterparts in sync. Use the existing authenticated claim, reservation and two-owner transfer paths. Leave DNS_PUBLISHER unset for Cloudflare. Setting it to `authoritative` requires a private `DNS_AUTHORITY.publish` RPC binding that dispatches to `Authority.publish` from authority.py. No service URL or TSIG key goes in the wallet. A missing binding or failed private write never retries against Cloudflare.

Before production, connect that binding through an authenticated private transport to the VPS, provide persistent independent DNSSEC trust anchors with a rollover process, TSIG credentials, two independent endpoints and an explicit mapping from approved hosts to their own zones. Never deploy the test mapping or pipe. Only the primary accepts writes. Keep reconciliation alarms active. TXT changes across zones are sequential and can briefly disagree. The publisher checks prior values and requires both servers to return the intended signed value before acknowledging each change. Retrying a partially completed change is idempotent.

## Persistent private mirror

Run two authoritative BIND processes on one VPS in a Docker namespace without
external networking. This frozen baseline has no public listener and accepts no
updates. It does not increase public quota. Never delegate to its placeholder
nameservers or publish its private rehearsal DS records.

From this directory, with Python 3.10+, dnspython and curl installed, run

```sh
python3 -B -m unittest test_shadow
python3 -B mirror.py /absolute/private/path/mirror.json
```

The mirror requires matching DNS wire answers with AD from both resolvers.
It preserves multipart TXT for standard, BTC and split Ark records and compares
direct Ark destinations with the directory digest. Other payloads are opaque
bytes. AD does not replace wallet validation. Unlisted names are not discovered.
Keep all exports, logs and keys outside source control.

For split Ark names carrying a hosted Lightning commitment, pass a second
input path after the output path. Use Node 24 with the wallet dependencies.
The private input is a JSON array from an independently trusted inventory.
Each entry needs alias, arkDigest (directory digest), identity (pinned compressed
public key), revision (approved sequence) and signed (the public profile and
signature envelope). Never include signing keys. Never derive the identity or
revision from the DNS answer or from the untrusted envelope alone. The SDK
verifies the signature and canonical hash. Both DNS providers must match the
hash for that alias, and the separate Ark digest must match the directory.
Missing or stale pins for a split commitment abort the entire export.

Build the lab image as above on the VPS. Copy shadow.sh, shadow.py and
mirror.json into a root-only directory. The two bind-mounted files must be
readable by UID 65534 inside the container, e.g. mode 0644 inside a root-owned
0700 parent. In that directory as root run

```sh
sh shadow.sh
docker exec satspath-dns-shadow python3 -B /shadow.py check
docker restart satspath-dns-shadow
docker exec satspath-dns-shadow python3 -B /shadow.py check
```

Wait for signing and replication after each start. The initial successful
verification pins local DNSKEY digests. Docker checks pins, serials, signatures
and all exported TXT over TCP and UDP every five minutes. Monitor health and
review key rollover manually. TSIG restricts transfers. Keep encrypted backups
of the satspath-dns-shadow volume containing private keys. Stop with
`docker stop satspath-dns-shadow`. Removing the container preserves the volume.
Use a fresh volume for a new snapshot.

Before public rollout follow the production prerequisites and private Worker
integration above. Include split Ark support, a complete provider export,
a separately hosted secondary and production keys. Test on a disposable
delegation first. Pause registration, transfer and rail changes during final
reconciliation while keeping payment reads available. Rehearse rollback
with DNSSEC validation intact. Keep both authorities, keys and old records
available through cached NS, DS and negative TTLs.

## NS-Global enrollment candidate

The mirror exporter also checks four known legacy names outside the public
directory. Reconcile the resulting names against a fresh zone inventory before
each rollout. Legacy values have no directory digest and must match both
validating resolvers. Never use DNS contents alone to authorize a payment.

The optional collector.sh runs a separate, read-only BIND primary for provider
enrollment. It signs an immutable snapshot with its own keys. Do not reuse the
private mirror volume, keys or input directory. Install collector.sh, collector.py,
shadow.py and mirror.json in a separate root-only directory as above. Supply
PRIMARY_IP (the VPS IPv4 address), optional PRIMARY_IPV6 (the global IPv6
address on the same server) and SOA_CONTACT (a monitored public mailbox
at satspath.com). Confirm that port 53 is free on each address and inbound
access is blocked by default before starting. The host network avoids Docker
port publishing. The launcher drops to UID 65534 before running Python or BIND.

Run sh collector.sh with both variables exported. Check with
`docker exec -u 65534 satspath-dns-collector python3 -B /collector.py check`.
This tests UDP/TCP signatures and exact TXT data locally. Independently check
that AXFR is denied to non-collector clients. Only permit TCP and UDP 53 to each configured primary address from the
corresponding NS-Global collector on the external interface. Use 204.87.183.53
for IPv4 and 2607:7c80:54:6::53 for IPv6. PRIMARY_IPV6 also enables notification
and transfer rules for the second collector address. Every startup revalidates
the generated named.conf before replacing it. Keep the same state volume, IPv4,
contact and frozen input when adding IPv6. Stop the old instance before starting
the new one. Never run two signers against the same volume. The provider uses source IP authorization, not the private mirror's
TSIG key. Zone transfers include all names. Never expose the private signer.

The candidate uses ns1.satspath.com and ns-global.kjsl.com in its private
zone data. This creates no parent records. Check the provider's current
[enrollment requirements](https://www.ns-global.zone/signup/) and obtain
confirmation at SOA_CONTACT. If the provider cannot see the SOA before
delegation, request pre-enrollment support. Do not point real payments at a
frozen snapshot. Verify independent signed answers and serial convergence,
configure authenticated updates and reconcile all destinations before rollout.
To retire this candidate, remove only its scoped firewall rules and stop
satspath-dns-collector. Preserve the volume for key recovery.

## Five-zone rehearsal and rollback

To fit a five-zone secondary slot budget without leaving `ark.daemon` on
Cloudflare Free, both hosted domains share five signed child zones:

1. `user._bitcoin-payment.satspath.com`
2. `user._bitcoin-payment.btc.satspath.com`
3. `user._bitcoin-payment.daemon.satspath.com`
4. `user._bitcoin-payment.btc.daemon.satspath.com`
5. `ark.satspath.com` (consolidates `<name>.user._bitcoin-payment.ark.satspath.com`
   for Founders and `<name>.user._bitcoin-payment.daemon.ark.satspath.com` for Daemon)

The branches are siblings (except inside `ark.satspath.com`, where RFC 4035
closest-encloser NSEC proofs cover both owners and wildcards). Count DNSSEC
metadata separately when checking limits with a provider. A five-slot account
needs its disposable test slot released after the test delegation and all
cached data expire, before enrolling the fifth live zone. Never publish lab DS
records.

### Automatic selection between split and unified TXT

Under `DNS_PUBLISHER=authoritative` with `DNS_UNIFIED=staging`:

- **Default user (no BOLT 12 offer, including Arkade Money LNURL or external
  Lightning addresses such as Blink):** pins `splitDns: true`, leaves the
  standard name empty (NXDOMAIN so Phoenix falls back to LNURL), and writes
  2 TXT records (`ark.satspath.com` and `btc.<domain>`). Configuring an
  external Lightning address does not enable BOLT 12.
- **BOLT 12 user (validated reusable mainnet `lno1` offer):** pins
  `unifiedDns: true` and writes 3 TXT records during transition: standard
  unified (`bitcoin:<btc>?lno=<bolt12>&ark=<ark>`), `btc.<domain>`, and a
  transition `ark.` copy inside `ark.satspath.com` so existing wallets can
  resolve Ark without modifying `@satspath/wasm` verification policy.
- **Sparrow without BOLT 12:** because Phoenix rejects any standard `bitcoin:`
  TXT without an `lno=` offer, Bitcoin-only BIP-353 wallets like Sparrow must
  use the explicit `<name>@btc.<domain>` alias when no BOLT 12 offer is set.
  Daemon Wallet displays and copies that `@btc.` alias after claim and in the
  alias rails view whenever on-chain is enabled without BOLT 12.

1. Rehearse with a separate disposable zone and keys after explicit approval.
   Verify TSIG-only transfers, denied unauthorized AXFR, unsigned and altered
   update rejection, identical DNSKEY, signed positive and negative answers,
   and serial convergence on every server. Check DS to DNSKEY from the root
   through Google and Cloudflare DoH and independently validate signatures.
   Stop only the disposable primary and repeat with uncached test names.
2. Record parent NS, DS, positive and negative TTLs and SOA timers. Back up both
   application state and signer state with pins and journals. Restore off-network
   and compare the prior pins before use. Missing shadow pins or interrupted
   initialization require restoring a consistent volume or explicitly enrolling a
   fresh empty volume. Keep the old volume. Never accept replacement keys on restart.
3. Before a live change, pause mutations and alarms that write DNS. Reconcile the
   complete provider export with both servers, including multipart data, disabled
   markers, unlisted names and pending revisions. Keep the parent records. Confirm
   room for rollback including growth since the export. If edits cannot be
   replayed within parent quotas, keep writes paused. Verify the exact provider
   behavior with retained parent TXT in the disposable test first.
4. If validation fails before delegation, leave the parent unchanged and stop only
   the staging writer. After an approved cutover, freeze changes and reconcile
   every acknowledged revision into the previous signed source before reverting.
   If the parent cannot serve the complete state, recover the signed child on
   its existing keys instead. With approval restore the previous NS and DS
   state together as rehearsed. Keep the child signed and available through
   all cached NS, DS, DNSKEY, TXT and negative TTLs. Do not disable parent
   DNSSEC. Recheck both resolvers before resuming the previous publisher.
5. **Reconciling a partial unified rotation:** the adapter preflights all three
   records and writes standard immediately before the transition `ark.` copy,
   then `btc.`. If interrupted mid-rotation, compare standard,
   `ark.satspath.com` and `btc.` against the pending Durable Object transfer
   record. Keep the pending transfer intact and let the transfer alarm retry to
   convergence once both authorities are healthy; do not force a manual rollback
   to the committed `old` row, because the standard URI may already contain the
   new revision and reject `old` as its expected prior value.
6. **Rolling back after private `splitDns` or `unifiedDns` aliases exist:**
   replaying acknowledged DNS records back into Cloudflare restores signed reads
   only. The Cloudflare `replaceDns` path intentionally refuses rows carrying
   pinned `splitDns` or `unifiedDns` flags (and private replacement refuses
   changing layout flags), so turning off `DNS_PUBLISHER` does not migrate
   those rows. Before cutover, either keep affected mutations frozen and recover
   the signed child zones on their existing keys, or rehearse converting both
   the stored Durable Object rows and DNS records to a Cloudflare-managed layout
   and verify an authorized owner rotation as well as signed reads before
   resuming writes.

## Monitoring

Run `python3 -B monitor.py /private/pins.json PRIMARY_IP SECONDARY_IP` for each
independent secondary with the reviewed pin format from shadow.py, and scrape
each monitor's node exporter textfile collector under `job="satspath-dns-monitor"`
so missing-probe alerts fire per instance. Write stdout
to a temporary file and rename into the Prometheus node exporter textfile
directory on success. Run every minute. Alert on missing or stale probe timestamp
(over 180 seconds), any down monitor target, any target missing
`satspath_dns_probe_timestamp_seconds`, any `satspath_dns_verified == 0`,
`satspath_dns_replicated == 0` for five minutes, or
`satspath_dns_signature_seconds < 259200` (warning) / `< 86400` (critical).
Declarative Prometheus alert rules matching these exact metric names,
`job="satspath-dns-monitor"`, and thresholds are provided in `alerts.yml`. The expiry
measurement samples DNSKEY and SOA only. Continue full inventory comparison and
independent TXT and negative probes. These scripts do not install any jobs.

### Undelegated le_dns rehearsal

Keep the temporary zone outside all five live alias zones. Publish only the
provider's ownership TXT on the parent. No parent NS or DS is needed for direct
authoritative queries. The provider accepts a zone with an intermediate
`_bitcoin-payment` label. Its published NS/NOTIFY destinations differed from
the two transfer source addresses in the rehearsal. Verify current source IPs
against provider records and firewall logs before adding narrowly scoped rules.
Require a dedicated TSIG key for transfers and deny dynamic updates.

Compare the primary DNSKEY over a trusted connection with each secondary.
Verify SOA serials, signed TXT (including a multipart record), NXDOMAIN and
NODATA with DNSSEC over UDP and TCP. Refuse unsigned AXFR. Increment the
disposable serial and check both transfer logs for authenticated IXFR. To
simulate primary loss, withdraw only the disposable zone, check refusal there,
query both replicas, then restore the saved configuration in a finally block.
Revalidate the previous inventory over IPv4 and IPv6. Direct verification
does not establish a public chain of trust.

The disposable stanza in the collector volume is temporary. The collector
regenerates named.conf at startup. Before cleanup, compare the current config
with ledns-lab.original and confirm that the lab is the only difference.
Restore just the previous configuration with named-checkconf and SIGHUP,
check the pinned inventory, remove only the firewall rules marked
ledns-lab-only and retire the test zone and its separate key material.
Coordinate removal of the ownership TXT with the domain owner. Keep existing
Cloudflare records intact. A five-zone rollout requires releasing the test slot.

The hosted browser tests preview one Bitcoin URI containing the registration's
on-chain and Ark addresses. They check the existing LNURL route independently.
The preview is test-only. Never derive a BOLT12 offer from LNURL or reuse a
fixture for payments. Keep split records until real wallet behavior, rotation,
recovery and the public DNSSEC chain have been verified.

### Interrupted enrollment and migration safeguards

On the first boot the collector restricts queries to the local server and
disables transfers and notifications until the signed snapshot passes both
address checks. Health checks never enroll keys. Pin publication uses a
temporary file and an exclusive hard link. A recovered volume with missing,
malformed or changed pins must remain offline.

If either staging launcher stops between generating keys and completing its
first enrollment, stop its restart loop and preserve the incomplete volume.
Compare its identity with backups and any published DS or externally trusted
pins. Only for a confirmed never-enrolled, never-delegated rehearsal, run the
launcher against a new empty volume (change both mounts to the same fresh
volume name). Recheck the snapshot and signatures before release. Otherwise
restore the entire verified state from backup. Never regenerate keys or
remove the initialized marker to recover an enrolled authority.

For split Ark changes the writer checks the standard name on both authorities
before accepting a change and again after replication. Deploy the guarded
backend before the client requiring standardChecked. Keep legacy Cloudflare
owner credentials available to existing BIP353 alarms during staging. Before
delegation, enroll each existing owner as described below or use the normal
signed withdrawal workflow. Never withdraw an owner record administratively.
Deploy the updated authority module before enabling automatic claims in the Worker.
New claims require a verified owner, split DNS scope and signed absence on both
replicas. Keep existing pins for migration. Never add a pin for an empty name.
Run `owner-check.py` with the lab dependencies to exercise both managed domains
against isolated signed zones.

### Preserving existing BIP353 owner records

1. Compare the exact Cloudflare TXT tagged `satspath-bip353`, the owner's
   persisted DNS URI, and both signed authorities. Join TXT chunks without
   separators. Stop on any mismatch. Do not derive an offer from LNURL.
2. Set `owner_aliases` on the gateway to the enrolled subset of
   `split_aliases`. Bind the private production writer as `DNS_AUTHORITY`.
   Set `BIP353_OWNER_PINS` on the edge to a JSON object mapping each enrolled
   alias to the SHA-256 hex digest of its original ASCII URI. Keep the pins
   stable across releases. Include all split names in `ARK_DNS_SPLIT`.
3. Use `DNS_CUTOVER_FREEZE=on` during the final inventory and delegation.
   Recheck the original values after the pause. Keep reads available.
   Enable `DNS_PUBLISHER=authoritative` and `DNS_UNIFIED=production` only
   with a working production signer and private service, never the test tunnel.
4. A Durable Object enrolls only when stored intent, pin and signed answers
   agree. Subsequent owner changes use the existing authorization and expiry
   checks. The writer compares the previous digest, requires an exact TXT
   prerequisite, and verifies both signed replicas before acknowledging.
   A lost receipt can only reconcile the previous or pending value.
   Preserve the per-alias journal when restoring. Do not repin on conflict.
5. Check owner status and signatures again before lifting the pause. After
   an acknowledged change the parent copy may be stale. Reconcile it before
   any rollback. Rehearse with `owner-check.py` and `failover.py` in a fresh
   networkless DNS lab container with the matching `authority.py`.

A split write and the final check of its standard name are not atomic. If that
check fails, retain the pending transfer and freeze new changes for that alias.
Compare the standard and split records on both authorities against the approved
revision, including owner P2PKH and P2SH records. Restore agreement on the
standard name before retrying the same revision. Never blindly roll back a
signed destination, advance the directory manually or overwrite an owner TXT.
Escalate persistent differences for owner reconciliation before cutover.

## Signet discovery fixture

`lab28@dns-lab.satspath.com` has one public TXT in the signed Cloudflare
parent, without a new delegation. Reproduce its exact ASCII content with

```sh
node --input-type=module -e "import {uri} from './lab28.mjs'; console.log(uri)"
delv @1.1.1.1 lab28.user._bitcoin-payment.dns-lab.satspath.com TXT
delv @8.8.8.8 lab28.user._bitcoin-payment.dns-lab.satspath.com TXT
```

Join the character strings of the single TXT without spaces. Expect a Signet
Taproot address, an lno offer restricted to the Signet genesis and a synthetic
tark address. No receiving node or operator is configured. Never fund these
destinations. Stop after address discovery. Keep lab27 on HTTPS only to test
Lightning Address discovery independently. No LNURL endpoint exists for lab28.

The opt-in unified encoder needs three previously authorized destinations.
It does not derive an offer from LNURL, modify owner records, synchronize the
legacy branches or change the production writer. The wallet reads the embedded
Ark address for reverse display only. Existing payment verification stays separate.
To retire the experiment, remove only the exact lab28 TXT after authorization
and allow the 300-second TTL to expire. Preserve lab27, NS, DS and real aliases.

### Private unified writer

The private authority accepts an optional unified value for the standard Ark
branch only, and a transition `compat: true` Ark record inside `ark.satspath.com`.
The trusted Worker must validate ownership, addresses, rails and the reusable
mainnet offer before sending it. The authority checks the wire shape and exact
Ark address, rejects non-compat split overrides and uses the complete prior URI
as an update prerequisite. On rotation, the standard record is always updated
before its transition `ark.` copy. The 1,400-byte cap leaves room for both
versions in a 4 KiB authenticated request. Long values are one RR split into
255-byte strings. Older clients still use the separate BTC and Ark branches.
This does not enable updates to the frozen OVH snapshot. See the Worker
rehearsal for recovery.
