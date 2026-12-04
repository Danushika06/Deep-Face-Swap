# DeepFaceID — Project Notes

## Gotchas

- When measuring live-session performance (fps, throughput), check `src/tools/replay_client.py`'s own `--fps` default (15) before trusting the result — it can silently cap measurements, making the *test tool* look like the bottleneck instead of the server. Pass `--fps 30` (or higher) to measure the server's real ceiling, not the tool's send rate.
