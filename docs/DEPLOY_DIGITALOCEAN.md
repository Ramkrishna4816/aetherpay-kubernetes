# DigitalOcean Bangalore

This covers only what differs on DigitalOcean. Follow it, then continue with the [deployment guide](DEPLOYMENT.md). **Each `create` command below starts billing.** Prices were read from DigitalOcean's site on 28 December 2026, so check them again.

| Resource | Choice | Cost |
| --- | --- | --- |
| Droplet | Basic, 2 GiB, 1 vCPU, 50 GiB disk, region `blr1` | $12 a month |
| Larger option | Basic, 2 GiB, 2 vCPU, 60 GiB disk | $18 a month |
| Cloud Firewall | Required, because Docker bypasses `ufw` | No charge |
| Reserved IP | Keeps the address if you replace the Droplet | No charge while assigned |
| Off-server backups | A Spaces bucket in another region, or another provider | See [pricing](https://www.digitalocean.com/pricing) |

Building the image needs the most memory. The guide's 2 GB of swap covers it.

## Create the server

Turn on two-factor sign-in for the account and add your SSH public key first. In the control panel choose **Bangalore, BLR1**, **Ubuntu 24.04 (LTS) x64**, the Basic plan, your SSH key and Monitoring. Or use [doctl](https://docs.digitalocean.com/reference/doctl/how-to/install/):

```bash
doctl compute size list | grep s-1vcpu-2gb       # confirm the size and price
doctl compute ssh-key list                       # copy the key ID
doctl compute droplet create aetherpay-demo --region blr1 --image ubuntu-24-04-x64 \
  --size s-1vcpu-2gb --ssh-keys KEY_ID --enable-monitoring --enable-ipv6 --tag-name aetherpay --wait
```

## Firewall

Replace `YOUR_IP` with your own public address. Attaching by tag also covers a replacement Droplet.

```bash
doctl compute firewall create --name aetherpay-edge --tag-names aetherpay \
  --inbound-rules "protocol:tcp,ports:22,address:YOUR_IP/32 protocol:tcp,ports:80,address:0.0.0.0/0,address:::/0 protocol:tcp,ports:443,address:0.0.0.0/0,address:::/0" \
  --outbound-rules "protocol:tcp,ports:all,address:0.0.0.0/0,address:::/0 protocol:udp,ports:all,address:0.0.0.0/0,address:::/0 protocol:icmp,address:0.0.0.0/0,address:::/0"
```

If your address changes, update the SSH rule, or use the Droplet console in the control panel.

## Address and DNS

```bash
doctl compute droplet list --tag-name aetherpay --format ID,PublicIPv4,PublicIPv6
doctl compute reserved-ip create --droplet-id DROPLET_ID
```

Point the `api` A record at the reserved IP. A reserved IPv4 address does not cover IPv6, so leave out the AAAA record. The `app` record always points to Vercel. Keep DNS wherever the domain is now, or move it to DigitalOcean. The records are the same.

## Alerts and backups

- Add Monitoring alerts for disk above 80%, memory above 90% and CPU above 90%, and an uptime check on `https://api.example.com/ready`.
- Droplet backups and snapshots help rebuild the server, but they live in the same account. They do not replace the [off-server copies](RECOVERY.md#off-server-copies).
- Put the backup bucket in another region, such as Singapore, so one regional failure cannot take both.
