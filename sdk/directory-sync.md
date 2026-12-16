# 从企业目录导出文件同步员工

`directory-sync.mjs` 读取企业提供的 UTF-8 LDIF 或 Microsoft Graph 用户 JSON 文件，向指定租户的 ServiceCat SCIM 2.0 接口同步员工。每次运行只处理本次文件。工具没有目录连接、抓取分页、定时轮询、密码同步、单点登录或自动删除功能。

## 先预览，再确认写入

1. 使用 Node.js 22.16 或更高版本。在工作台员工目录设置中选定目录成员的统一角色，复制**当前租户地址**并生成目录令牌。
2. 通过企业密钥管理工具把令牌单独写入仓库外的普通文件，如 `~/.config/servicecat/scim.token`。文件只含令牌本身，可保留末尾换行。建议用 `chmod 600` 限制访问。不要把令牌写进命令行、导出文件、日志或版本库。
3. 在项目根目录运行以下命令，把示例地址和文件路径换成真实值。地址以 `/api/scim/v2` 结尾，默认租户省略 `/t/acme`，工具自行追加 `/Users`。

```sh
node sdk/directory-sync.mjs \
  --base-url https://servicecat.example.com/t/acme/api/scim/v2 \
  --format ldif --file ./employees.ldif \
  --token-file "$HOME/.config/servicecat/scim.token"
```

预览也会向指定服务发送只读查询。逐行核对输出与导出文件，尤其是新建或重新启用的成员。确认输入文件和租户正确后，在同一条命令末尾追加 `--apply`。工具会重新读取文件和服务端状态，重新计算差异再写入。需在预览与应用之间保持导出文件不变。Graph 导出把参数替换为 `--format graph --file ./employees.json`，同样先预览。

成功时标准输出为一行 JSON。计数包括 `create`、`update`、`unchanged`、`applied`。预览的 `applied` 始终是 0。`actions[].row` 为从 1 起算的用户序号，非物理行号。`changes` 只列出字段名，`active` 为目标状态。输出省略姓名、账号标识、令牌和服务端原始响应。

## 输入和映射

只导出需要同步的员工及必要属性。每条 LDIF 用空行分隔，支持注释、空格续行和双冒号 Base64 值。禁止变更指令和外部文件引用。

```ldif
version: 1

dn: uid=example,ou=people,dc=example,dc=com
entryUUID: 12345678-1234-5678-9abc-def012345678
uid: example
displayName: 王小明
nsAccountLock: FALSE
```

| SCIM 字段   | LDAP / AD LDIF                                                                                                          | Microsoft Graph JSON               |
| ----------- | ----------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| externalId  | 必填 entryUUID 或 objectGUID，采用规范 UUID。支持 AD 二进制 GUID 的 Base64，自动处理前三段字节序。两者并存须一致        | id                                 |
| userName    | 依次优先 userPrincipalName、uid、sAMAccountName                                                                         | userPrincipalName                  |
| displayName | displayName，缺省取 cn                                                                                                  | displayName                        |
| active      | userAccountControl 十进制值含禁用位 2 则停用，或 nsAccountLock、msDS-UserAccountDisabled 为 TRUE 则停用。多个标记须一致 | accountEnabled，必须是 JSON 布尔值 |

LDIF 仅使用上表明确的状态标记，不从时间、密码、分组或员工缺席推断离职。输出 `statusSource` 为 `directory` 表示使用导出状态。缺状态时，已有账号保持原状（`preserved`），新账号以停用状态创建（`inactive-default`）。请先核实实际在职状态再提供明确的启用标记。

Graph 接受用户数组或如下含 `value` 数组的完整导出。须先在企业侧处理分页，带下一页或增量链接的响应、删除记录和重复字段都会被拒绝。

```json
{
  "value": [
    {
      "id": "76543210-1234-5678-9abc-def012345678",
      "userPrincipalName": "example@example.com",
      "displayName": "陈小青",
      "accountEnabled": true
    }
  ]
}
```

## 一致性与限制

- 以 `externalId` 为唯一关联，不按姓名接管已有账号。UUID 统一为小写，其他目录 ID 支持英文字母、数字和 `._@:-`，最长 128 字符。登录名规范化为 NFKC，最长 64 字符，禁止双引号和反斜杠。显示名最长 128 字符。同租户请使用唯一且稳定的标识来源，不能假设 Graph id 与 AD objectGUID 相等。
- 首次写入前完成全批校验。按 `externalId eq` 和 `userName eq` 分别查询，拒绝重复身份、登录名冲突和不唯一结果。新建用 POST，已有成员仅 PATCH 变化字段，并带上查询时的 `meta.version` 作为 `If-Match`。同样的输入重跑无变化时不写入。未列出的账号完全不动，不发送 DELETE、角色、密码或其他目录属性。
- 仅接受 HTTPS 或本机回环 HTTP，拒绝重定向。单文件最多 500 名员工、4 MiB，令牌文件最多 4096 字节，单次响应最多 128 KiB，单请求限时 10 秒，网络阶段总限时 5 分钟。分批导出时保持跨批次的身份和登录名唯一。
- 写入逐条执行，整批无事务。服务端校验失败、超时或连接异常时立即停止并以非零状态退出。HTTP 409 常见于已占用的本地登录名，412 表示成员版本已变化。已确认写入数不包括回执丢失的请求。先重新预览并在工作台核实实际状态，再决定是否继续。
