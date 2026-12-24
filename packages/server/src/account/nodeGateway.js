// 网关实现在桌面包里。这里用 .js 加同名 .d.ts 转接：打包器照常跟进，
// 而本包的类型检查只看声明，不必引入桌面的 Electron 和 DOM 类型。
export { runNodeGateway } from '../../../../apps/desktop/src/backend/node/main'
