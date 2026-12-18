# Output schema

## manifest.json (selected fields)

```json
{
  "source": { "path": "...", "sha256": "...", "title": "..." },
  "payload": {
    "variable": "DATA",
    "side_labels": { "left": "Previous", "right": "Final" },
    "base64_payloads_omitted": 123
  },
  "counts": {
    "screens": 99,
    "flows": 5,
    "key_changes": 14,
    "review_checks": 8,
    "status": { "ui": 56, "logic": 11 }
  }
}
```

## Side mapping

Parser detects Previous/Final (or Old/New, Before/After) from the HTML title/body.
Compact schemas using `a` / `b` map to left/right labels accordingly.
