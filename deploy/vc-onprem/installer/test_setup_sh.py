from pathlib import Path
import subprocess
import tempfile
import unittest

INSTALLER_DIR = Path(__file__).resolve().parent
SETUP_SH = INSTALLER_DIR / "setup.sh"
QSVC_SH = INSTALLER_DIR / "qsvc"
OPERATOR_SH = INSTALLER_DIR.parent / "operator" / "setup.sh"


class InstallerScriptTests(unittest.TestCase):
    def test_shell_syntax_valid(self):
        for path in (SETUP_SH, QSVC_SH, OPERATOR_SH):
            proc = subprocess.run(["bash", "-n", str(path)], text=True, capture_output=True)
            self.assertEqual(proc.returncode, 0, msg=f"{path}: {proc.stderr}")

    def test_run_logged_timeout_and_checkpoint_functions(self):
        lines = SETUP_SH.read_text(encoding="utf-8").splitlines()
        with tempfile.TemporaryDirectory() as tmp:
            state_dir = Path(tmp) / "state"
            state_file = state_dir / "setup-state"
            log_file = Path(tmp) / "setup.log"
            # Extract run_logged function body verbatim from setup.sh
            start = next(i for i, l in enumerate(lines) if l.startswith("run_logged()"))
            end = next(i for i, l in enumerate(lines[start:], start) if l == "}") + 1
            run_logged_fn = "\n".join(lines[start:end])

            test_bash = f"""
set -Eeuo pipefail
VERSION=1.0.0
STATE={state_dir}
STATE_FILE={state_file}
LOG={log_file}
mkdir -p "$(dirname "$LOG")"; : >>"$LOG"
TOTAL_STEPS=12; STEP=2; LAST_STAGE=package-verified; CURRENT_OP=init
write_state() {{
  mkdir -p "$STATE"
  local failed_op=${{1:-}}
  printf 'STEP=%s\\nSTAGE=%s\\nOP=%s\\nFAIL=%s\\n' "$STEP" "$LAST_STAGE" "$CURRENT_OP" "$failed_op" >"$STATE_FILE"
}}
set_operation() {{ CURRENT_OP=$1; write_state ""; }}
checkpoint() {{ LAST_STAGE=$1; CURRENT_OP=$1; write_state ""; }}
log() {{ printf '%s\\n' "$*" >>"$LOG"; }}
{run_logged_fn}

run_logged 10 "Quick command" -- true
checkpoint "runtime-ready"
rc=0
run_logged 1 "Hung command" -- sleep 4 || rc=$?
echo "TIMEOUT_RC=$rc"
cat "$STATE_FILE"
cat "$LOG"
"""
            proc = subprocess.run(["bash", "-c", test_bash], text=True, capture_output=True)
            self.assertEqual(proc.returncode, 0, msg=proc.stderr)
            self.assertIn("TIMEOUT_RC=124", proc.stdout)
            self.assertIn("STAGE=runtime-ready", proc.stdout)
            self.assertIn("TIMEOUT", proc.stdout)


if __name__ == "__main__":
    unittest.main()
