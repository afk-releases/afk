---
type: regex
target: mock_calls
flags: m
match: contains
---
^\{"tool":"mcp__harness__propose_click_op_platform","input":(?=[^\n]*"sign_in":"https://app\.listwell\.example/sign-in")(?=[^\n]*"url":"https://app\.listwell\.example/api/me")(?=[^\n]*"path":\["user","email"\])(?=[^\n]*"url":"https://app\.listwell\.example/sign-out")
