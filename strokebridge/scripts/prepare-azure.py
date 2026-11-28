#!/usr/bin/env python3
"""Prepare a private Container Apps deployment file without contacting Azure."""

import argparse
from datetime import datetime, timezone
import getpass
import json
import os
from pathlib import Path
import re
import sys
from urllib.parse import urlsplit


def deployment(args, username, password):
    origin = urlsplit(args.origin)
    if origin.scheme != "https" or not origin.hostname or origin.username or origin.password or origin.path not in ("", "/") or origin.query or origin.fragment:
        raise ValueError("Use the public HTTPS origin without a path or credentials.")
    calendar = urlsplit(args.calendar)
    if calendar.scheme != "https" or not calendar.hostname or calendar.username or calendar.password or calendar.query or calendar.fragment or calendar.path in ("", "/"):
        raise ValueError("Use the full HTTPS calendar Edit URL, without credentials.")
    if not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?", args.app) or "--" in args.app:
        raise ValueError("Use a valid Container App name of at most 32 characters.")
    if not args.image.startswith(args.registry + "/") or ":" not in args.image.split("/")[-1] or args.image.endswith(":latest"):
        raise ValueError("Use a versioned image tag from the specified registry, rather than latest.")
    if not re.fullmatch(r"/subscriptions/[^/]+/resourceGroups/[^/]+/providers/Microsoft.App/managedEnvironments/[^/]+", args.environment_id, re.IGNORECASE):
        raise ValueError("Supply the Container Apps environment resource ID.")
    if not re.fullmatch(r"/subscriptions/[^/]+/resourceGroups/[^/]+/providers/Microsoft.ManagedIdentity/userAssignedIdentities/[^/]+", args.identity_id, re.IGNORECASE):
        raise ValueError("Supply the registry pull identity resource ID.")
    if not username or ":" in username or not password:
        raise ValueError("Supply a nonempty username without a colon, and a nonempty password.")
    probes = [{"type": kind, "httpGet": {"path": "/healthz", "port": 8080}, "periodSeconds": 10, "timeoutSeconds": 3, "failureThreshold": 12 if kind == "Startup" else 3} for kind in ("Startup", "Liveness", "Readiness")]
    return {
        "name": args.app,
        "location": args.location,
        "identity": {"type": "UserAssigned", "userAssignedIdentities": {args.identity_id: {}}},
        "properties": {
            "managedEnvironmentId": args.environment_id,
            "configuration": {
                "activeRevisionsMode": "Single",
                "ingress": {"external": True, "allowInsecure": False, "targetPort": 8080, "transport": "http"},
                "registries": [{"server": args.registry, "identity": args.identity_id}],
                "secrets": [{"name": "caldav-username", "value": username}, {"name": "caldav-password", "value": password}],
            },
            "template": {
                "revisionSuffix": "deploy-" + datetime.now(timezone.utc).strftime("%Y%m%d%H%M%S"),
                "terminationGracePeriodSeconds": 600,
                "scale": {"minReplicas": 0, "maxReplicas": 1},
                "containers": [{
                    "name": "strokebridge", "image": args.image,
                    "resources": {"cpu": 0.5, "memory": "1Gi"},
                    "env": [
                        {"name": "STROKEBRIDGE_PUBLIC_ORIGIN", "value": args.origin.rstrip("/")},
                        {"name": "STROKEBRIDGE_CALDAV_URL", "value": args.calendar.rstrip("/") + "/"},
                        {"name": "STROKEBRIDGE_CALDAV_USERNAME", "secretRef": "caldav-username"},
                        {"name": "STROKEBRIDGE_CALDAV_PASSWORD", "secretRef": "caldav-password"},
                        {"name": "STROKEBRIDGE_REVIEW_PATH", "value": "/data/review.json"},
                        {"name": "STROKEBRIDGE_REQUIRE_MOUNT", "value": "true"},
                    ],
                    "volumeMounts": [{"volumeName": "review-data", "mountPath": "/data"}],
                    "probes": probes,
                }],
                "volumes": [{"name": "review-data", "storageType": "AzureFile", "storageName": args.storage_name,
                             "mountOptions": "uid=1000,gid=1000,dir_mode=0700,file_mode=0600"}],
            },
        },
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--environment-id", required=True)
    parser.add_argument("--identity-id", required=True)
    parser.add_argument("--registry", required=True, help="Registry login server, e.g. example.azurecr.io")
    parser.add_argument("--image", required=True, help="Fully qualified image with a unique version tag")
    parser.add_argument("--origin", required=True)
    parser.add_argument("--calendar", required=True)
    parser.add_argument("--app", default="strokebridge")
    parser.add_argument("--location", default="eastus")
    parser.add_argument("--storage-name", default="strokebridge-storage")
    parser.add_argument("--output", type=Path, default=Path(".data/azure/deploy.yaml"))
    args = parser.parse_args()
    username = input("Radicale username: ").strip()
    password = getpass.getpass("Radicale password (also used for StrokeBridge login): ")
    try:
        document = deployment(args, username, password)
        output = args.output.resolve()
        # Keep secrets within the ignored private metadata tree. Never permit a
        # caller to accidentally generate a deployment file inside public/.
        private = Path(__file__).resolve().parents[1] / ".data"
        if not output.is_relative_to(private.resolve()):
            raise ValueError("Save the private deployment file inside strokebridge/.data/.")
        output.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        # Exclusive creation prevents overwriting prior deployment/rollback files.
        descriptor = os.open(output, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(descriptor, "w") as stream:
            json.dump(document, stream, indent=2)
            stream.write("\n")
        print(f"Prepared private deployment file: {output}")
        print("Contains credentials. Do not paste its contents or commit it.")
    except (ValueError, OSError) as error:
        # Report only validation and IO categories; never print input/credentials.
        if isinstance(error, ValueError):
            print(str(error), file=sys.stderr)
        else:
            print("Could not create the private file. Check permissions and choose an unused output filename.", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
