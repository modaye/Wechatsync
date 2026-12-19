import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ToutiaoAdapter } from '../toutiao'
import type { RuntimeInterface } from '../../../runtime/interface'
import type { Article, HeaderRule } from '../../../types'

const UPLOAD_URL =
  'https://mp.toutiao.com/spice/image?upload_source=20020002&aid=1231&device_platform=web'
const PUBLISH_URL =
  'https://mp.toutiao.com/mp/agw/article/publish?source=mp&type=article&aid=1231'

const dataUri = 'data:image/png;base64,iVBORw0KGgo='
const article: Article = {
  title: '测试标题',
  markdown: '',
  html: `<p>正文</p><img src="${dataUri}" alt="图">`,
}

const uploadOk = {
  code: 0,
  data: {
    image_url: 'https://p3-sign.toutiaoimg.com/tos-cn-i/test~tplv.png',
    image_uri: 'tos-cn-i/test',
    image_width: 640,
    image_height: 480,
  },
}

function makeRuntime() {
  const fetch = vi.fn(async (url: string): Promise<Response> => {
    if (url.includes('/spice/image')) {
      throw new Error(`图片上传不应在 Service Worker 中直接发起: ${url}`)
    }
    throw new Error(`Unexpected request: ${url}`)
  })
  let nextRule = 0
  const headerRules = {
    add: vi.fn(async (_rule: HeaderRule) => `rule-${++nextRule}`),
    remove: vi.fn(async (_id: string) => {}),
    clear: vi.fn(async () => {}),
  }
  const executeScript = vi.fn(
    async (_tabId: number, func: (...args: unknown[]) => unknown, args: unknown[]) => {
      // 图片上传：在模拟页面中真实执行注入函数
      if (typeof args[1] === 'string' && args[1].includes('/spice/image')) {
        return await func(args[0], args[1])
      }
      // 发布请求：返回模拟接口响应
      return { success: true, data: { err_no: 0, data: { pgc_id: '7720863304561738266' } } }
    }
  )
  const tabs = {
    query: vi.fn(async (pattern: string) =>
      pattern.includes('/profile_v4/graphic/') ? [{ id: 7, url: 'https://mp.toutiao.com/profile_v4/graphic/publish' }] : []
    ),
    create: vi.fn(async () => ({ id: 9 })),
    waitForLoad: vi.fn(async () => {}),
    executeScript,
    remove: vi.fn(async (_tabId: number) => {}),
  }
  const runtime = {
    type: 'extension',
    fetch,
    headerRules,
    tabs,
  } as unknown as RuntimeInterface
  return { fetch, headerRules, tabs, executeScript, runtime }
}

describe('ToutiaoAdapter', () => {
  let adapter: ToutiaoAdapter
  let port: ReturnType<typeof makeRuntime>
  let pageFetch: ReturnType<typeof vi.fn>

  beforeEach(async () => {
    port = makeRuntime()
    pageFetch = vi.fn(async () => {
      return new Response(JSON.stringify(uploadOk), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })
    vi.stubGlobal('fetch', pageFetch)
    adapter = new ToutiaoAdapter()
    await adapter.init(port.runtime)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('图片上传在头条页面上下文中执行，并回填 image_uri 属性', async () => {
    const result = await adapter.publish(article)

    expect(result).toMatchObject({
      platform: 'toutiao',
      success: true,
      postId: '7720863304561738266',
      postUrl: 'https://mp.toutiao.com/profile_v4/graphic/publish?pgc_id=7720863304561738266',
      draftOnly: true,
    })

    // 1. 图片上传：通过 tabs.executeScript 在头条页面内发起 fetch
    expect(port.executeScript).toHaveBeenCalledTimes(2)
    const uploadCall = port.executeScript.mock.calls[0]!
    expect(uploadCall[0]).toBe(7)
    expect(uploadCall[2]).toEqual([dataUri, UPLOAD_URL])
    expect(pageFetch).toHaveBeenCalledTimes(1)
    const [fetchUrl, fetchInit] = pageFetch.mock.calls[0] as [string, RequestInit]
    expect(fetchUrl).toBe(UPLOAD_URL)
    expect(fetchInit.method).toBe('POST')
    expect(fetchInit.credentials).toBe('include')
    expect((fetchInit.body as FormData).get('image')).toBeInstanceOf(Blob)
    // 关键回归：不再从 Service Worker 直接请求上传接口
    expect(port.fetch).not.toHaveBeenCalledWith(UPLOAD_URL, expect.anything())

    // 2. 发布请求：替换后的图片写入表单
    const publishCall = port.executeScript.mock.calls[1]!
    expect(publishCall[2][0]).toBe(PUBLISH_URL)
    const params = new URLSearchParams(publishCall[2][1] as string)
    expect(params.get('title')).toBe('测试标题')
    expect(params.get('article_ad_type')).toBe('0')
    expect(params.get('pgc_feed_covers')).toBe('[]')
    const content = params.get('content') || ''
    expect(content).toContain('https://p3-sign.toutiaoimg.com/tos-cn-i/test~tplv.png')
    expect(content).toContain('web_uri="tos-cn-i/test"')
    expect(content).toContain('<div class="pgc-img">')
    expect(content).not.toContain('data:image')
  })

  it('已存在的头条页面可直接复用，不必新建标签', async () => {
    await adapter.publish(article)
    expect(port.tabs.create).not.toHaveBeenCalled()
  })

  it('上传接口返回 403 时给出明确错误并暴露原始状态', async () => {
    pageFetch.mockResolvedValueOnce(
      new Response('forbidden', { status: 403, headers: { 'content-type': 'text/plain' } })
    )
    await expect(adapter.uploadImageByUrl(dataUri)).rejects.toThrow(
      /图片上传失败 \(status=403, content-type=text\/plain\)/
    )
  })

  it('发布过程中图片上传失败会中断并返回真实错误', async () => {
    pageFetch.mockResolvedValueOnce(
      new Response('forbidden', { status: 403, headers: { 'content-type': 'text/plain' } })
    )
    const result = await adapter.publish(article)
    expect(result.success).toBe(false)
    expect(result.error).toMatch(/图片上传失败 \(status=403/)
    // 不应继续调用发布接口，避免把 data URI 写进草稿后只报 err_no=7115
    expect(port.executeScript).toHaveBeenCalledTimes(1)
  })

  it('上传返回非 JSON 时给出解析错误', async () => {
    pageFetch.mockResolvedValueOnce(
      new Response('<html>blocked</html>', { status: 200, headers: { 'content-type': 'text/html' } })
    )
    await expect(adapter.uploadImageByUrl(dataUri)).rejects.toThrow(/图片上传响应解析失败/)
  })

  it('没有可用标签时创建头条发布页并等待加载', async () => {
    port.tabs.query.mockResolvedValue([])
    await adapter.uploadImageByUrl(dataUri)
    expect(port.tabs.create).toHaveBeenCalledWith('https://mp.toutiao.com/profile_v4/graphic/publish', false)
    expect(port.tabs.waitForLoad).toHaveBeenCalledWith(9, 30000)
    expect(port.executeScript.mock.calls[0]![0]).toBe(9)
  })

  it('恢复的旧标签页无法注入脚本时新建专用标签页重试并复用', async () => {
    port.executeScript.mockRejectedValueOnce(
      new Error(
        'Cannot access contents of the page. Extension manifest must request permission to access the respective host.'
      )
    )

    const result = await adapter.publish(article)

    expect(result.success).toBe(true)
    expect(port.tabs.create).toHaveBeenCalledTimes(1)
    expect(port.tabs.create).toHaveBeenCalledWith('https://mp.toutiao.com/profile_v4/graphic/publish', false)
    expect(port.tabs.waitForLoad).toHaveBeenCalledWith(9, 30000)
    // 第一次在旧 tab(7) 注入失败，之后上传与发布都复用新 tab(9)
    expect(port.executeScript.mock.calls.map((call) => call[0])).toEqual([7, 9, 9])
    // 发布结束后关闭专用标签页
    expect(port.tabs.remove).toHaveBeenCalledTimes(1)
    expect(port.tabs.remove).toHaveBeenCalledWith(9)
  })

  it('刚创建的标签页若已失效会再次新建并重试', async () => {
    port.tabs.query.mockResolvedValue([])
    port.executeScript.mockRejectedValueOnce(new Error('No tab with id: 9'))

    await adapter.uploadImageByUrl(dataUri)

    expect(port.tabs.create).toHaveBeenCalledTimes(2)
    expect(port.tabs.waitForLoad).toHaveBeenCalledTimes(2)
    expect(port.executeScript).toHaveBeenCalledTimes(2)
  })
})
