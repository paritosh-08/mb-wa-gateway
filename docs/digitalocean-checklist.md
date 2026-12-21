# DigitalOcean provisioning checklist

This checklist covers one API-only WhatsApp gateway for one linked number. Start with a recorder-only test on a fresh Supabase project, a test DigitalOcean project, and a spare WhatsApp number with no customer data or sensitive chat history. The gateway can import existing history as soon as it links.

## Provision the baseline

- [ ] **One always-on Basic Droplet.** Start with Ubuntu 24.04 LTS, 1 shared vCPU, 2 GiB RAM, and 50 GiB SSD. The [published price](https://www.digitalocean.com/pricing/droplets) for this size is $12/month before backups and Supabase. This is a starting size, not a measured capacity requirement. Watch CPU and memory during pairing, history import, and attachment processing before resizing.
- [ ] **Cloud Firewall and approved SSH keys.** Restrict SSH to approved sources. Do not expose the gateway's port 3000 directly. For the first test, call the API on the Droplet over loopback. If the PromptQL workspace or another system needs remote access, use a private route or restricted HTTPS ingress. Allow outbound access to WhatsApp, Supabase, and the image registry.
- [ ] **Keep the WhatsApp link on disk.** Use a protected Docker volume mounted at `/data`; the gateway stores the link in `/data/wa-auth`. The volume survives container replacement and a Droplet reboot, not deletion of the Droplet. If you mount a host directory instead, follow the [ownership and permission rules](gateway-api.md#running-the-api). Never run two gateways against the same link. Before go-live, set up an encrypted off-host backup and test restoring it without starting a second live recorder.
- [ ] **Monitoring and alerts.** Enable [Droplet monitoring](https://docs.digitalocean.com/products/monitoring/) for CPU, RAM, and disk. `/health` checks only that the process responds. Check the WhatsApp connection and failed writes separately through the authenticated [status API](gateway-api.md#get-apiv1status). Watch media failures and queue skips during history import.

### Optional resources

- **Same-region Block Storage Volume:** Use one if the session disk must move to a replacement Droplet.
- **Reserved IPv4:** Use one if the inbound IP must survive Droplet replacement. If the outbound IP also needs to stay fixed, [configure and verify outbound routing](https://docs.digitalocean.com/products/networking/reserved-ips/how-to/outbound-traffic/) separately. Assigning a Reserved IP alone does not change the outbound source IP.

No load balancer, DigitalOcean Managed Database, or Spaces bucket is needed. Supabase stores the archive and private attachments. Do not use App Platform for this setup: its [container filesystem is temporary and does not support volumes](https://docs.digitalocean.com/products/app-platform/details/limits/), so the current gateway would lose its saved link when the container is replaced.

## Run the first test

1. **Set up Supabase first.** Apply the [checked-in migrations](../supabase/migrations) in order to the fresh test project. Follow the [schema setup](../README.md#apply-the-gateway-schema-once) if applying them manually. Confirm the `wa-media` bucket is private. The running gateway uses only the project's HTTPS `SUPABASE_URL` and backend `SUPABASE_SECRET_KEY`; do not pass the database URI to it.
2. **Pull a versioned image on the Droplet.** `ghcr.io/paritosh-08/mb-wa-gateway:0.1.0-dev.1` is the initial test candidate. Record the image digest used for the test. If the package is private, authenticate to GHCR as an operator with read access before pulling. Do not put registry credentials or runtime secrets in Git, chat, or logs.
3. **Start one gateway.** Set a unique `API_ACCESS_TOKEN` and the two Supabase settings in a protected file on the Droplet. Leave `RELAY_MCP_URL` and `RELAY_DATA_ENCRYPTION_KEY` unset. With Docker installed, this example uses a loopback-only port and a named volume:

   ```sh
   docker run -d --name mb-wa-gateway-test --init --restart unless-stopped \
     --env-file /etc/mb-wa-gateway-test.env \
     --publish 127.0.0.1:3000:3000 \
     --mount type=volume,source=mb-wa-gateway-test-auth,target=/data \
     ghcr.io/paritosh-08/mb-wa-gateway:0.1.0-dev.1
   ```

4. **Verify before and after pairing.** Expect `/health` to return `200`. Check that status without a token returns `401` and authenticated status shows `hosted: true` and `connection: idle`. Pair using the [gateway API](gateway-api.md#liveness-and-recorder-controls) and the spare phone after confirming you are authorized to archive its test history. Keep the pairing code out of logs and shared chat. Wait for `connected`; `202` means the attempt started, not that it succeeded. Send a test DM and a supported attachment. Confirm the rows and private attachment appear in the test Supabase project. Check history only for the data WhatsApp actually sends; it does not guarantee a complete archive.
5. **Check recovery.** Replace the test container without unlinking, keep the same volume and test Supabase project, and start only one container at a time. Confirm it reconnects without a new pairing code and records a new test message. Check that earlier rows did not duplicate.
6. **Clean up.** Unlink the test account and confirm on the phone that the linked device is gone. Stop the gateway and remove the disposable test resources and secrets when no longer needed. Unlinking does not delete rows or private objects from Supabase.

Test the [opt-in DM relay](mcp-dm-relay.md) separately after recorder-only capture and recovery pass.
