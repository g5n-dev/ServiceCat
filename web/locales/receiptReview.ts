export default {
  登记端侧回执: 'Register an endpoint receipt',
  确认端侧结果: 'Confirm endpoint result',
  标记异常: 'Flag an issue',
  登记并拦截: 'Register and block replay',
  确认审核通过: 'Approve result',
  确认异常并停止: 'Confirm issue and stop',
  '请仅在本人已核实端侧执行完成后登记。登记后将等待人工审核，后台不会再次执行，也不会自动回滚。':
    'Register only after you personally verify that the endpoint completed this action. The task will await human review. The server will neither repeat nor automatically undo the action.',
  '请核对回执与用户原话。审核通过后，后台不会再次执行该动作。':
    'Check the receipt against the customer’s request. Approval will not repeat this action.',
  '标记异常将停止任务。端侧已执行的动作不会自动回滚，请在业务系统中核实处理。':
    'Flagging an issue stops this task. The endpoint action will not be reversed automatically. Check the business system for any necessary correction.',
  '已登记端侧回执，等待人工审核': 'Endpoint receipt registered. Awaiting human review.',
  端侧结果已通过审核: 'Endpoint result approved',
  已标记异常并停止任务: 'Issue flagged and task stopped',
  回执编号: 'Receipt ID',
  执行时间: 'Execution time',
  登记时间: 'Reported at',
  回执来源: 'Receipt source',
  管理员登记: 'Administrator',
  端侧上报: 'Endpoint',
  '可用 1–128 个英文字母、数字、点、下划线、冒号或短横线。':
    'Use 1–128 letters (A–Z, a–z), digits, periods, underscores, colons or hyphens.',
  审核意见: 'Review note',
  '请输入 1–500 个字符。': 'Enter 1–500 characters.',
  '任务状态或回执已变化，请关闭后重新核对。':
    'The task or receipt changed. Close this dialog and verify the latest details.',
  '执行时间无效或晚于当前时间。': 'Enter a valid execution time that is not in the future.',
  '回执或任务状态已变化，请刷新后核实。': 'The receipt or task changed. Refresh and verify its status.',
  '请核对回执编号。': 'Check the receipt ID.',
}
