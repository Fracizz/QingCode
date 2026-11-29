// HTTPS 网页 App 的通知由系统接收，即使页面已挂起。这里只显示通用提示。
self.addEventListener('push', (event) => {
  let data
  try { data = event.data?.json() } catch { /* 推送格式变化时仍显示一条可见通知。 */ }
  const english = data?.language === 'en'
  const approval = data?.kind === 'approval'
  const body = approval
    ? english ? 'Open QingCode Next to respond.' : '打开 QingCode Next 处理待审批事项。'
    : english ? 'Open QingCode Next to check your conversation.' : '打开 QingCode Next 查看对话进度。'
  event.waitUntil(self.registration.showNotification('QingCode Next', {
    body, icon: '/web/icon.png', tag: approval ? 'qingcode-approval' : 'qingcode-turn',
  }))
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  event.waitUntil((async () => {
    const pages = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    const page = pages.find((client) => client.url.startsWith(`${self.location.origin}/web/`))
    if (page) await page.focus()
    else await self.clients.openWindow('/web/')
  })())
})
