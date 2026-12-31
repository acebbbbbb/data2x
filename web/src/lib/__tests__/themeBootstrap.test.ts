import { describe, expect, it } from 'vitest'
import html from '../../../index.html?raw'

// index.html 是首帧前的唯一主题声明点：若把 data-ui 交给 Vue 挂载后再写，
// 冷启动会先按旧 glass.css 的冷蓝主题绘制，再跳到 LGD 暖色环境图。

describe('首帧主题声明（防冷启动闪旧主题）', () => {
  it('html 静态带 data-ui="lgd"，不依赖 JS 挂载', () => {
    expect(html).toMatch(/<html[^>]*\bdata-ui="lgd"/)
  })

  it('预加载 LGD 环境底图，首访不用等 JS 执行后才发起图片请求', () => {
    const preload = html.match(/<link[^>]*rel="preload"[^>]*>/)?.[0] ?? ''
    expect(preload).toContain('as="image"')
    expect(preload).toContain('/assets/lgd-environment.png')
  })
})
