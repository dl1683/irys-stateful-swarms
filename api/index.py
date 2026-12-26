"""Vercel ASGI entrypoint for the Financial Verification Workbench."""
from src.workbench import create_workbench_app

app = create_workbench_app()
