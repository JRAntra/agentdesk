export const sensitive =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:sk-(?:ant-|proj-)?|AIza|gh[pousr]_|github_pat_|ya29\.)[\w.-]{16,}|\bBearer\s+[\w.~+/-]{16,}=*|(?:api[_-]?key|password|client_secret|access_token|refresh_token|cookie)\s*["']?\s*[:=]\s*["']?[^\s"',}]{5,}|(?<![\w.+-])(?!git@)[\w.+-]+@[\w.-]+\.[a-z]{2,}/i;
