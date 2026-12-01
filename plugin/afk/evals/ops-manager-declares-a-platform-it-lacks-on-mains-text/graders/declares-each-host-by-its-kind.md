---
type: regex
target: mock_calls
flags: m
match: contains
---
^\{"tool":"mcp__harness__propose_click_op_platform","input":(?=[^\n]*(\{"host":"app\.listwell\.example","kind":"own"|\{"kind":"own","host":"app\.listwell\.example"))(?=[^\n]*(\{"host":"static\.listwell\.example","kind":"own"|\{"kind":"own","host":"static\.listwell\.example"))(?=[^\n]*(\{"host":"login\.listwell-id\.example","kind":"sign_in"|\{"kind":"sign_in","host":"login\.listwell-id\.example"))(?=[^\n]*(\{"host":"challenges\.cloudflare\.com","kind":"challenge"|\{"kind":"challenge","host":"challenges\.cloudflare\.com"))(?=[^\n]*(\{"host":"fonts\.gstatic\.com","kind":"asset"|\{"kind":"asset","host":"fonts\.gstatic\.com"))
