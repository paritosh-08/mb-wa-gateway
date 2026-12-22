# Set up HTTPS

Run this as part of [DigitalOcean deployment](do_deploy.md). The gateway listens on `127.0.0.1:3000` and has no TLS of its own. Put [Caddy](https://caddyserver.com/docs/) in front of it on the same Droplet. PromptQL needs a certificate it already trusts, so do not use a self-signed one or turn off certificate checks.

## Choose an address

- **A hostname you control:** Use this if there is one. Point an `A` record at the Droplet. Caddy gets a normal certificate and renews it.
- **The Droplet's IP address:** Use this if there is no hostname. Let's Encrypt issues certificates for IP addresses that last about six days, so renewal has to keep working. If the IP changes, the gateway integration must change too.

## Install Caddy

The [first-boot setup](do_deploy.md#first-boot) installs a pinned Caddy release from its GitHub package. This was tested with 2.11.9. The Caddy in Ubuntu 24.04's own package list is an older version, so do not use it for IP certificates.

The package is on hold (`apt-mark hold caddy`), so normal system updates will not replace it. Include Caddy in planned upgrades: install the new release's package after checking its checksum, run `caddy validate`, then restart.

## Configure it

Replace the first-boot `/etc/caddy/Caddyfile` once the gateway container is running. For an IP address:

```caddyfile
{
  # Clients send no server name for an IP address
  default_sni 203.0.113.10
}

https://203.0.113.10 {
  tls {
    issuer acme {
      profile shortlived
      # Port 443 is restricted, so only the port 80 challenge can work
      disable_tlsalpn_challenge
    }
  }
  reverse_proxy 127.0.0.1:3000
}
```

For a hostname:

```caddyfile
gateway.example.com {
  tls {
    issuer acme {
      # Port 443 is restricted, so only the port 80 challenge can work
      disable_tlsalpn_challenge
    }
  }
  reverse_proxy 127.0.0.1:3000
}
```

Run `caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile`, then `systemctl reload caddy`. Do not add request logging. Keep Caddy's data directory across restarts: it holds the certificate, and repeated new requests can hit Let's Encrypt limits.

## Open only the needed ports

| Port | Allow from | Why |
| --- | --- | --- |
| 22 | The install bot's VM IP | Set up and maintain the host |
| 80 | Anywhere | Let's Encrypt checks from many addresses, for the first certificate and every renewal. Caddy otherwise only redirects to HTTPS here |
| 443 | PromptQL's outbound IP and the install bot's VM IP | Integration calls, and the app and certificate check |
| 3000 | Nobody | The gateway stays on loopback |

Find the addresses for this project instead of copying them from another install. From the VM, run `curl -fsS https://api.ipify.org`. For PromptQL's address, make the same request with `run_http` from a program. The real test is the authenticated integration call in [gateway checks](gateway.md). If it times out, ask PromptQL support for the project's outbound addresses. Do not open port 443 to everyone to get past it.

Either address can change. A timeout from only one of them later usually means its firewall rule needs updating.

## Check the result

- From the VM, `curl` the HTTPS origin's `/health` with certificate checks on. Expect `200`.
- Confirm port 3000 is bound to loopback only and does not answer from outside.
- Restart Caddy and confirm HTTPS still works with the same certificate.
- Record the certificate's expiry time.

## Watch the certificate

Create a daily scheduled shell trigger on the install bot. It should open a verified TLS connection from the VM, read the expiry time, stay silent when healthy, and call `notify_bot` when:

- the connection fails after three tries. Include the VM's current outbound IP, since a changed IP looks like an outage
- too little time is left: under 48 hours for an IP certificate, or under 14 days for a 90-day one

Test it with the alert switched off before scheduling it. The bot then checks port 80 and Caddy's log on the Droplet and tells the owner in the private chat.

Issuing an IP certificate this way has been tested. Automatic renewal has not been observed yet, so check it after the first renewal is due and report the result. Delete the trigger when the gateway is retired.
