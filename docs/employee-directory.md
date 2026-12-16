# 企业员工目录接入

在**目标租户**登录管理员账户，打开「系统设置 → 账户与角色 → 企业目录接入」。也可以用 ⌘K 或 Ctrl+K 搜索「员工管理」。租户管理页负责工作空间的开通与停用。

[查看管理员配置窗口](screenshots/directory.png) · [客户端同步说明](../sdk/directory-sync.md) · [浏览器验收](../tests/directory-setup.spec.ts)

| 企业现有能力 | 接入方式 | 谁发起同步 |
| --- | --- | --- |
| 支持推送 SCIM 2.0 Users 的身份系统 | 在企业端映射下表四个属性，填入租户地址和令牌 | 企业端按自身计划发起 |
| LDAP 或 Active Directory 导出 | 将指定员工的 LDIF 文件交给同步工具 | 预览后显式应用 |
| Microsoft Graph 用户数据 | 将授权导出的用户列表 JSON 交给同一工具 | 预览后显式应用 |

## 首次接入

1. 选择统一的员工角色。默认「坐席」用于处理会话。「运营」还能管理业务配置和策略，请先核对同步范围。目录不能创建管理员或客户。
2. 复制租户地址，点击「启用并生成令牌」。在企业端的 SCIM 用户预配中填写基础地址与 Bearer 令牌。令牌只在本次窗口展示，服务端保存摘要。关闭窗口前将令牌存入企业凭据库。
3. 点「只读验证连接」。这一步使用新令牌从当前页面访问 Users，不创建账户。随后在企业端测试连接，先只给一名测试员工分配应用。刷新账户列表，核对 SCIM 标记、显示名和角色。
4. 新员工需由本租户管理员设置本地密码后才能登录。停用测试员工，核对已有登录失效。重新启用前检查该员工原有的本地凭据和角色。确认无误后再扩大同步范围。

默认空间使用 `/api/scim/v2`，其他租户使用 `/t/<slug>/api/scim/v2`。本机回环地址只用于开发验证。外部调用需要自行配置企业 HTTPS 网关，保留租户路径与 Authorization，将请求转到受控的本机入口。现有服务只接受本机 Host 并检查 Origin。页面验证无法确认外网连通性。

| 字段 | 数据类型 | 同步行为 |
| --- | --- | --- |
| `userName` | 1–64 字符 | 登录名，规范化后同租户唯一。重命名会撤销旧登录。 |
| `externalId` | 1–128 字符 | 推荐映射到稳定的员工编号。创建后不可更换，不自动接管同名本地账号。 |
| `displayName` | 1–128 字符 | 显示名，支持更新或移除。 |
| `active` | 布尔值 | 为 false 时停用并撤销会话。创建时省略默认启用，建议显式传值。 |

## 协议范围

实现 [SCIM 核心用户模型](https://www.rfc-editor.org/rfc/rfc7643.html#section-4.1)与 [SCIM HTTP 协议](https://www.rfc-editor.org/rfc/rfc7644.html)的受限子集。企业端只勾选以上属性与用户 schema，取消额外的组、密码、角色和扩展字段。使用 Microsoft Entra 配置自动预配时，可参考[企业应用的租户地址配置](https://learn.microsoft.com/en-us/entra/identity/app-provisioning/use-scim-to-provision-users-and-groups)。这里未做厂商兼容性认证。

- 支持 `GET /ServiceProviderConfig`、`GET /Users`、`POST /Users`，以及按资源 id 调用 `GET`、`PATCH`、`PUT`、`DELETE`。请求体使用 `application/scim+json` 或 JSON，最大 16 KiB。
- 列表支持按 `userName`、`externalId` 等值筛选，起始位置从 1 开始，每页最多 100 条。更新时可提交读取的 ETag 作为 If-Match。版本冲突应重新读取再处理。
- 员工暂时离岗使用 `active=false`。DELETE 会停用并移出同步列表，保留本地身份和唯一标识以防被复用。每租户上限 10,000 个受管身份，含已移除的记录。目录本地审计滚动保留 1,000 条。
- 轮换令牌会废止旧令牌。若同时切换角色，当前目录成员统一变更并撤销受影响的登录。点「停止同步」仅废止令牌，已有账户保持原状。需要停用员工时应先向目录提交停用操作。
- 暂未实现 Groups、跨组角色映射、SAML 或 OIDC 单点登录、密码同步和直接轮询企业 LDAP 或 Graph。导出桥接每次最多 500 名、4 MiB，逐人提交。失败后重新预览，不按缺席记录推断离职。

[路由与持久化](../server/scim.ts) · [租户、撤权和事务测试](../tests/scim.test.ts) · [导出桥接测试](../tests/directory-sync.test.ts)
