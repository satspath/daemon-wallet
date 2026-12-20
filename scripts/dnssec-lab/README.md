# Local DNSSEC capacity rehearsal

Run from this directory with Docker on Linux.

```sh
docker build -t satspath-dns-lab:local .
./lab.sh
```

The image build downloads Ubuntu packages. The rehearsal has no external network, published ports, permanent keys or real payment addresses. It creates a signed parent under `.test` and four child zones under that parent. BIND verifies each complete signed file. Python checks DS and DNSKEY starting at the local parent, then compares the first, middle and last TXT response of every child over both UDP and TCP. The temporary authority has recursion disabled. The container exits after verification and discards the signing keys and zone files.

With 10,000 names per domain and two TXT records per name, this measures signing, zone loading and sample resolution. It does not estimate concurrent registrations, payment throughput, latency of public recursive resolvers, or the maximum capacity of the host.

## Production prerequisites

- Keep web, mail, NIP-05 and LNURL endpoints in the current parent zone. Delegate only `user._bitcoin-payment.{host}` and `user._bitcoin-payment.btc.{host}` for the root and daemon hosts. Confirm the parent provider supports NS and DS at each exact label. Keep the original DNSSEC chain intact during staging.
- Provision independent authoritative servers and persistent, protected signing keys. Enable ongoing resigning, monitor signature expiry, zone serials and transfers, and rehearse restore and rollover. Use authenticated replication. Keep update interfaces private. The lab image is disposable.
- Adapt both the registration and the wallet transfer publisher. They currently use Cloudflare record operations. Persist revisions and reconcile both zones after interrupted updates before reporting success. The two zone changes do not propagate atomically. Preserve the Nostr identity and current destination until the change is confirmed.
- Test on a disposable signed delegation from the public root with both wallet DNS providers, mobile relay fallback, stale proofs, negative answers and a secondary failover. Rehearse rollback. The local parent in the lab cannot validate this path.
- Export all existing records and alias routes, including legacy entries. Freeze mutations during the final reconciliation. Compare every destination and signed answer on both servers before delegating. Monitor cached data and negative TTLs through the change. Do not remove old data or revoke keys while cached delegations or DS records can still be used.

### Read-only inventory

Run `python3 snapshot.py /absolute/private/path/new-directory` with Python 3.10+ and curl. Use a fresh directory outside this repository. Compare `SHA256SUMS` with a second export after stopping changes. Each .inc is a TXT-only fragment with relative names and the existing service TTL of 300 seconds. Never commit the output. Validate the fragments with the correct origin, SOA and NS in isolation.

The script requires authenticated-data answers over HTTPS from Google and Cloudflare, matching TXT content and Ark digests, and an unchanged directory. This preflight relies on the validators' AD flags. It does not replace local chain verification by the wallet. It cannot discover records absent from the public alias directory, and does not export Lightning callbacks, Nostr keys, private storage or pending changes. Reconcile against a provider export and back up the independent application state before any cutover.
