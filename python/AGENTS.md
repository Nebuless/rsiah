# Python kernel guide

`harsi_kernel` is the persistent Python execution boundary used by the REPL.

## Where to look

- `harsi_kernel/worker.py` runs the persistent IPython worker and Unix-socket
  JSON-RPC server.
- `harsi_kernel/rpc_client.py` implements the framed client transport.
- `harsi_kernel/namespaces/` registers the tool namespaces exposed to Python.
- `harsi_kernel/snapshot.py` handles state snapshots and spill.
- `harsi_kernel/validators.py` validates tool arguments.
- `tests/` contains Python-side tests, including tool-description coverage.

## Transport and environment

The client uses a four-byte big-endian frame length with a 64 MiB limit.
Keep framing and error handling compatible with the TypeScript REPL bridge.
The kernel package requires Python 3.12 or newer; its dependencies are declared
in `harsi_kernel/pyproject.toml`.
