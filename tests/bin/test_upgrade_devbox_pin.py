import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

HELPER = Path(__file__).resolve().parents[2] / "home/bin/upgrade-devbox-pin"
OLD_ARM = "a" * 64
OLD_X86 = "b" * 64
NEW_ARM = "c" * 64
NEW_X86 = "d" * 64
SETUP = f'''NVIM_VERSION="v0.13.0"
NVIM_AARCH64_TARBALL_URL="https://github.com/neovim/neovim/releases/download/${{NVIM_VERSION}}/nvim-linux-arm64.tar.gz"
NVIM_AARCH64_TARBALL_SHA256="{OLD_ARM}"
NVIM_X86_64_TARBALL_URL="https://github.com/neovim/neovim/releases/download/${{NVIM_VERSION}}/nvim-linux-x86_64.tar.gz"
NVIM_X86_64_TARBALL_SHA256="{OLD_X86}"
UNISON_VERSION="2.54.0"
UNISON_AARCH64_ARTIFACT_URL="https://artifactory-content.stripe.build/artifactory/thirdparty-managed/unison/unison-2.54.0-linux-aarch64/{OLD_ARM}/unison-2.54.0-linux-aarch64.tar.gz"
UNISON_AARCH64_ARTIFACT_SHA256="{OLD_ARM}"
'''
TEST = 'assert_contains "$setup" "NVIM_VERSION=\\"v0.13.0\\""\n'


class UpgradeDevboxPinTest(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix="upgrade-devbox-pin-")
        root = Path(self.directory.name)
        (root / "test").mkdir()
        self.setup_sh = root / "setup.sh"
        self.setup_test = root / "test/setup_test.sh"
        self.setup_sh.write_text(SETUP)
        self.setup_test.write_text(TEST)
        digests = root / "digests.json"
        digests.write_text(json.dumps({
            "https://github.com/neovim/neovim/releases/download/v0.14.0/nvim-linux-arm64.tar.gz": NEW_ARM,
            "https://github.com/neovim/neovim/releases/download/v0.14.0/nvim-linux-x86_64.tar.gz": NEW_X86,
        }))
        self.env = {**os.environ, "UPGRADE_DEVBOX_PIN_DIGESTS": str(digests)}

    def tearDown(self):
        self.directory.cleanup()

    def pin(self, prefix, version):
        return subprocess.run([str(HELPER), str(self.setup_sh), prefix, version], env=self.env, capture_output=True, text=True)

    def test_templated_release_updates_version_checksums_and_test_assertion(self):
        result = self.pin("NVIM", "0.14.0")
        self.assertEqual(result.returncode, 0, result.stderr)
        text = self.setup_sh.read_text()
        self.assertIn('NVIM_VERSION="v0.14.0"', text)
        self.assertIn(f'NVIM_AARCH64_TARBALL_SHA256="{NEW_ARM}"', text)
        self.assertIn(f'NVIM_X86_64_TARBALL_SHA256="{NEW_X86}"', text)
        self.assertIn('NVIM_VERSION=\\"v0.14.0\\"', self.setup_test.read_text())

    def test_prebuilt_artifact_is_refused_without_changes(self):
        result = self.pin("UNISON", "2.55.0")
        self.assertEqual(result.returncode, 3)
        self.assertIn("UNISON_AARCH64 use prebuilt artifacts", result.stderr)
        self.assertEqual(self.setup_sh.read_text(), SETUP)

    def test_same_version_changes_nothing(self):
        result = self.pin("NVIM", "0.13.0")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.setup_sh.read_text(), SETUP)
        self.assertEqual(self.setup_test.read_text(), TEST)


if __name__ == "__main__":
    unittest.main()