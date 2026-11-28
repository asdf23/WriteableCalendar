"""Validate deployment isolation and secret references without contacting Azure."""
import importlib.util
from pathlib import Path
from types import SimpleNamespace
import unittest

spec = importlib.util.spec_from_file_location("prepare_azure", Path(__file__).resolve().parents[1] / "scripts/prepare-azure.py")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class DeploymentTests(unittest.TestCase):
    def arguments(self, **changes):
        values = dict(
            origin="https://review.example", calendar="https://calendar.example/demo/",
            app="strokebridge", location="eastus", registry="demo.azurecr.io",
            image="demo.azurecr.io/strokebridge:demo-001", storage_name="strokebridge-storage",
            environment_id="/subscriptions/test/resourceGroups/demo/providers/Microsoft.App/managedEnvironments/demo",
            identity_id="/subscriptions/test/resourceGroups/demo/providers/Microsoft.ManagedIdentity/userAssignedIdentities/pull",
        )
        values.update(changes)
        return SimpleNamespace(**values)

    def test_private_single_writer_deployment(self):
        result = module.deployment(self.arguments(), "synthetic-user", "synthetic-password")
        config = result["properties"]["configuration"]
        template = result["properties"]["template"]
        self.assertFalse(config["ingress"]["allowInsecure"])
        self.assertEqual(template["scale"], dict(minReplicas=0, maxReplicas=1))
        container = template["containers"][0]
        env = {item["name"]: item for item in container["env"]}
        self.assertEqual(env["STROKEBRIDGE_CALDAV_PASSWORD"], dict(name="STROKEBRIDGE_CALDAV_PASSWORD", secretRef="caldav-password"))
        self.assertEqual(env["STROKEBRIDGE_REQUIRE_MOUNT"]["value"], "true")
        self.assertEqual(container["volumeMounts"][0]["mountPath"], "/data")
        self.assertEqual(template["volumes"][0]["storageName"], "strokebridge-storage")
        self.assertIn("uid=1000", template["volumes"][0]["mountOptions"])
        self.assertEqual({probe["httpGet"]["path"] for probe in container["probes"]}, {"/healthz"})
        self.assertEqual(config["registries"][0]["identity"], self.arguments().identity_id)

    def test_rejects_unsafe_urls_and_unversioned_images(self):
        for changes in [dict(origin="http://review.example"), dict(origin="https://user:pass@review.example"),
                        dict(origin="https://review.example/path"), dict(calendar="https://calendar.example/"),
                        dict(calendar="https://user:pass@calendar.example/demo/"),
                        dict(image="demo.azurecr.io/strokebridge:latest"), dict(image="another.azurecr.io/app:001"),
                        dict(app="invalid--name"), dict(environment_id="not-an-id")]:
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                module.deployment(self.arguments(**changes), "synthetic-user", "synthetic-password")
        with self.assertRaises(ValueError):
            module.deployment(self.arguments(), "bad:user", "synthetic-password")


if __name__ == "__main__":
    unittest.main()
