export default {
  连接器不存在: 'Connector not found.',
  '连接器仍有能力引用，请先解除绑定': 'Unlink the tools that still use this connector first.',
  免认证连接器不能设置凭据: 'Select an authentication method to enter credentials.',
  清除凭据请切换为免认证: 'Select no authentication to clear the credentials.',
  请填写连接器凭据: 'Enter the connector credentials.',
  '连接方式或地址变更，请重新输入凭据':
    'Re-enter the credentials after changing the endpoint or authentication.',
  '连接地址必须固定，不能包含模板、凭证或锚点':
    'Enter a fixed URL without placeholders, credentials or fragments.',
  'HTTP 连接基地址不能带查询参数，请在能力中设置':
    'Set query parameters on the HTTP tool instead of the base URL.',
  '外部能力须使用 HTTPS，本机调试可使用 HTTP':
    'Use HTTPS for remote tools. HTTP is allowed for local testing.',
  'Basic 认证需要用户名且不能包含冒号或控制字符':
    'Enter a Basic username without colons or control characters.',
  自定义认证头名称无效或与保留请求头冲突: 'The header name is invalid or reserved.',
  不支持的连接协议或认证方式: 'Unsupported protocol or authentication method.',
  管理连接器: 'Manage connectors',
  新增连接器: 'Add connector',
  编辑连接器: 'Edit connector',
  保存连接器: 'Save connector',
  启用连接器: 'Enable connector',
  连接器已保存: 'Connector saved',
  '多个能力可以共用服务地址和认证凭据。': 'Share an endpoint and credentials across multiple tools.',
  暂无连接器: 'No connectors yet',
  连接器名称: 'Connector name',
  连接协议: 'Protocol',
  关联能力: 'Linked tools',
  'HTTP 基地址': 'HTTP base URL',
  '在能力中填写相对路径。请勿在地址中填写凭据。':
    'Enter a relative path on each tool. Keep credentials out of the URL.',
  '填写完整的服务端点地址。请勿在地址中填写凭据。':
    'Enter the full endpoint URL. Keep credentials out of the URL.',
  认证方式: 'Authentication',
  无需认证: 'No authentication',
  自定义请求头: 'Custom header',
  用户名: 'Username',
  请求头名称: 'Header name',
  请求头值: 'Header value',
  清除已存凭据: 'Remove saved credentials',
  '留空保留现有凭据，输入新值即可替换': 'Leave blank to keep existing credentials',
  '保存后将移除凭据并停用认证。': 'Saving will remove the credentials and turn off authentication.',
  '服务地址或认证配置已更改，请重新填写凭据。':
    'Enter new credentials for the updated endpoint or authentication settings.',
  '停用后，关联能力将无法调用。解除全部关联后才能更改协议或删除连接器。':
    'Disabling the connector stops all linked tools. Unlink them before changing the protocol or deleting the connector.',
} satisfies Record<string, string>
