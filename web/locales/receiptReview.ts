export default {
  费用及其他条件待核实: 'Fee and other conditions unconfirmed',
  费用待核实: 'Fee unconfirmed',
  '本轮未提交新的变更。': 'No new change was submitted in this turn.',
  查看原申请: 'View original request',
  返回费用澄清: 'Back to fee clarification',
  '原申请关联已变化，请核对费用澄清轮次。':
    'The original request link changed. Review the fee clarification.',
  '第 {query} 轮费用澄清关联第 {action} 轮申请。此处显示申请当前状态。':
    'The fee clarification in turn {query} refers to the request in turn {action}. This is its current status.',
  历史端侧回执: 'Historical endpoint receipt',
  '前置查单缺少系统读取记录，请核实后重新申请。':
    'The required order lookup is unverified. Check the order before requesting the action again.',
  返回查询任务: 'Return to inquiry task',
  查询结果缺失: 'Missing inquiry result',
  '未保留有效的查询结果，请重新查询。': 'No valid inquiry result is available. Run the inquiry again.',
  '此步骤必须由系统查询，无法确认端侧结果。请标记异常。':
    'The system must perform this lookup. Flag the client receipt as an issue.',
  '此步骤必须由系统查询，不支持登记端侧回执。':
    'The system must perform this lookup. Client receipts are not accepted.',
  '能力配置或授权已变更，请核对配置或取消任务。':
    'The capability or its permissions changed. Check the configuration or cancel the task.',
  '授权已变更，请核对本轮回复。': 'Permissions changed. Check the reply in this turn.',
  '原操作关联已变化，请核对查询轮次。': 'The linked action has changed. Check the original inquiry.',
  '第 {n} 笔申请': 'Request {n}',
  返回查询轮次: 'Return to inquiry',
  '第 {query} 轮查询引用了第 {action} 轮操作。此处显示操作当前状态。':
    'The inquiry in turn {query} refers to the action in turn {action}. This is its current status.',
  '仅查询本次会话中的操作记录，不会修改订单。':
    'Only records in this conversation will be read. The order will not change.',
  '操作记录查询需要独立的内置订单查询步骤。':
    'Reading the action history requires a standalone built-in order lookup.',
  '订单记录的查询授权已变更。': 'Permission to read order records has changed.',
  '订单查询缺少有效的会话来源。': 'The order inquiry has no valid conversation source.',
  '原订单操作的授权或来源已失效。': 'The original action lacks a valid source or authorization.',
  '当前无法查询这项订单操作的记录，请联系人工客服核实。':
    'This action could not be checked. Ask support to verify it.',
  查询本会话的退款记录: 'Read the refund record in this conversation',
  查询本会话的取消订单记录: 'Read the cancellation record in this conversation',
  查询本会话的修改收货地址记录: 'Read the address change record in this conversation',
  退款进度: 'Refund status',
  取消订单进度: 'Cancellation status',
  改址进度: 'Address change status',
  已读取记录: 'Record found',
  未找到记录: 'No matching record',
  地址不一致: 'Address mismatch',
  无法查询: 'Unavailable',
  缺少订单号: 'Missing order ID',
  '本次会话没有匹配的记录，请核对订单号或联系人工客服。':
    'No matching record in this conversation. Check the order ID or contact support.',
  '请与客户核对申请地址，暂时无法确认改址结果。':
    'Confirm the requested address with the customer. The change could not be verified.',
  '请联系人工客服核实办理结果。': 'Ask support to verify the outcome.',
  '请补充要查询的订单号。': 'Ask for the order ID.',
  '无法定位原记录，请核对本轮回复。': 'The original record is unavailable. Check the reply in this turn.',
  '此任务已取消，未执行。': 'This task was cancelled before it ran.',
  '审批已结束，仅供查看历史路径。': 'Approval closed. This view shows the recorded path.',

  查看引用的订单操作: 'View linked order action',
  部分完成: 'Partially completed',
  '外部订单操作尚待核实。': 'The external order action is awaiting verification.',
  '订单操作已执行，后续步骤已停止。': 'The order action ran. Later steps were stopped.',
  '后续步骤已停止，不会自动执行。': 'Later steps have stopped and will not resume automatically.',
  '{n} 个后续步骤已停止，不会自动执行。': '{n} later steps have stopped and will not resume automatically.',
  查看已停止的步骤: 'View stopped step',
  查看订单操作: 'View order action',
  查看最新核实结果: 'View latest verification',

  '经人工核实，外部操作未执行。': 'Manual verification found that the external action did not run.',
  '外部请求的订单号与原申请不一致。': 'The outgoing order ID does not match the request.',
  '外部请求的操作与原申请不一致。': 'The outgoing operation does not match the request.',
  '外部请求的收货地址与原申请不一致。': 'The outgoing shipping address does not match the request.',
  '外部订单变更必须绑定原订单号。': 'An external order change must include the original order ID.',
  '外部改址请求必须绑定原收货地址。':
    'An external address change must include the requested shipping address.',
  退款: 'Refund',
  已执行: 'Executed',
  未执行: 'Not executed',
  核实订单结果: 'Verify order outcome',
  核实结果已记录: 'Verification recorded',
  '未收到核实回执，请先刷新任务查看最新结果。':
    'No confirmation received. Refresh the task to check the latest outcome.',
  待核实原因: 'Reason for review',
  业务系统中的实际结果: 'Actual outcome in the business system',
  核实依据: 'Verification evidence',
  '填写业务流水号等核实依据，勿含敏感信息。':
    'Enter a transaction reference or other evidence. Exclude sensitive information.',
  '客户会收到核实结果，不含依据。系统不会重发请求或恢复后续任务。':
    'The customer sees only the outcome. No request will be resent. Later steps stay stopped.',
  确认核实结果: 'Confirm outcome',
  确认已执行: 'Confirm executed',
  确认未执行: 'Confirm not executed',
  '请在业务系统核对原订单和操作，勿重复提交。':
    'Check the original order and action in the business system. Do not resubmit.',
  由管理员记录核实结果: 'An administrator must record the outcome',
  人工核实: 'Manual verification',
  核实人: 'Verified by',
  已人工核实: 'Verified by staff',
  待人工核实: 'Awaiting manual verification',
  '已核实 · 已执行': 'Verified · Executed',
  '已核实 · 未执行': 'Verified · Not executed',
  批准路径: 'Approval path',
  取消路径: 'Cancellation path',
  '外部回执的订单号不匹配。': 'The receipt references a different order.',
  '外部回执的操作不匹配。': 'The operation on the receipt does not match.',
  '外部回执未能确认结果。': 'The receipt does not confirm the outcome.',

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
