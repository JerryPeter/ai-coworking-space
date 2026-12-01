"""Imported first by every test that loads api.config: a fixed DUMMY API token, so the suite runs without a
.env and never uses the real one (python-dotenv does not override variables that are already set).

Not a secret; any non-placeholder value satisfies the start-up check in api/config.py.
"""
import os

DUMMY_TOKEN = "DUMMY-TEST-TOKEN-not-a-secret-0000"
os.environ["CONTROL_CENTER_API_TOKEN"] = DUMMY_TOKEN
