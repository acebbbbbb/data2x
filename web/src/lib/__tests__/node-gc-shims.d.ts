// 测试专用最小 Node 类型声明：runsPipeline R7 GC 生命周期测试动态 import node:v8 / node:vm。
// 项目 tsconfig 只含 vite/client 类型（无 @types/node）；这里只声明用到的两个函数，不改 tsconfig。
declare module 'node:v8' {
  export function setFlagsFromString(flag: string): void
}
declare module 'node:vm' {
  export function runInNewContext(code: string): unknown
}
