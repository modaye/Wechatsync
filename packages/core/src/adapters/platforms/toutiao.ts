/**
 * 今日头条适配器
 *
 * 关键修复：图片上传改为在头条页面上下文（MAIN world）中发起请求。
 * 头条的 `/spice/image` 接口受 secsdk CSRF 防护，服务端会校验由页面 secsdk
 * 注入的 `x-secsdk-csrf-token`（以及页面同源的 Origin/Referer、ttwid cookie）。
 * 扩展 Service Worker 中直接 fetch 无法拿到有效 token，会被 403 拒绝。
 * 在已加载 secsdk 的头条页面里执行 fetch 时，secsdk 会自动补齐请求头。
 */
import { CodeAdapter, type ImageUploadResult } from '../code-adapter'
import type { Article, AuthResult, SyncResult, PlatformMeta, HeaderRule } from '../../types'
import type { PublishOptions } from '../types'
import { createLogger } from '../../lib/logger'

const logger = createLogger('Toutiao')

const TOUTIAO_PUBLISH_URL = 'https://mp.toutiao.com/profile_v4/graphic/publish'
const TOUTIAO_UPLOAD_URL =
  'https://mp.toutiao.com/spice/image?upload_source=20020002&aid=1231&device_platform=web'

/**
 * 头条接口枚举（与网页端发布表单一致）：
 * - 封面类型 LK：NONE=1, SINGLE=2, MULTI=3
 * - 广告类型 T$：TOUTIAO=3（投放广告赚收益）, THIRD=4（自营广告）, NONE=2（不投放）
 * - 作品声明 En.PO：self_idea=5（个人观点，仅供参考）
 */
const COVER_TYPE_SINGLE = 2
const COVER_TYPE_NONE = 1
const ARTICLE_AD_TYPE_TOUTIAO = 3
const INFO_SOURCE_SELF_IDEA = 5
const MEDIA_INFO_URL = 'https://mp.toutiao.com/mp/agw/media/get_media_info'

/**
 * 判断是否为"已存在标签页无法注入脚本"一类错误。
 * Chrome 在扩展重载/浏览器重启恢复的旧标签页上会拒绝 scripting.executeScript
 * （报 manifest 未申请 host 权限），此时需换用新建的标签页。
 */
function isTabNotInjectableError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /Cannot access contents of (?:the page|url)|manifest must request permission|No tab with id|The tab was closed/i.test(
    message
  )
}

/**
 * 在头条页面 MAIN world 中执行：把 data URI 还原为 Blob 并上传图片。
 * 注意：该函数会被 chrome.scripting.executeScript 序列化后注入页面，
 * 不能引用函数外部的任何变量。
 */
async function uploadImageInToutiaoPage(dataUri: string, uploadUrl: string) {
  try {
    const comma = dataUri.indexOf(',')
    if (comma === -1) {
      return { ok: false, status: 0, contentType: '', text: '', error: '无效的图片 data URI' }
    }
    const meta = dataUri.slice(0, comma)
    const body = dataUri.slice(comma + 1)
    const mime = (meta.match(/^data:([^;,]+)/) || [])[1] || 'image/jpeg'
    let bytes: Uint8Array
    if (/;base64/i.test(meta)) {
      const binary = atob(body)
      bytes = new Uint8Array(binary.length)
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i)
      }
    } else {
      bytes = new TextEncoder().encode(decodeURIComponent(body))
    }
    const ext = (mime.split('/')[1] || 'jpg').replace(/[^a-z0-9]/gi, '') || 'jpg'
    const formData = new FormData()
    const blobBytes = new Uint8Array(bytes)
    formData.append('image', new Blob([blobBytes], { type: mime }), `image.${ext}`)

    const response = await fetch(uploadUrl, {
      method: 'POST',
      credentials: 'include',
      body: formData,
    })
    const text = await response.text()
    return {
      ok: true,
      status: response.status,
      contentType: response.headers.get('content-type') || '',
      text,
    }
  } catch (error) {
    return {
      ok: false,
      status: 0,
      contentType: '',
      text: '',
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

export class ToutiaoAdapter extends CodeAdapter {
  readonly meta: PlatformMeta = {
    id: 'toutiao',
    name: '头条',
    icon: 'https://sf1-ttcdn-tos.pstatp.com/obj/ttfe/pgcfe/sz/mp_logo.png',
    homepage: TOUTIAO_PUBLISH_URL,
    capabilities: ['article', 'draft', 'image_upload', 'cover'],
  }

  readonly preprocessConfig = {
    outputFormat: 'html' as const,
    removeLinks: true,
    removeEmptyImages: true,
    removeDataAttributes: true,
    flattenNestedBold: true,
    unwrapSingleChildSpans: true,
  }

  private readonly HEADER_RULES: Array<Omit<HeaderRule, 'id'>> = [
    {
      urlFilter: '*://mp.toutiao.com/*',
      headers: {
        Origin: 'https://mp.toutiao.com',
        Referer: 'https://mp.toutiao.com/profile_v4/graphic/publish',
      },
      resourceTypes: ['xmlhttprequest'],
    },
  ]

  /**
   * 本扩展新建的专用头条页面标签。Chrome 重启/扩展重载后恢复的旧标签
   * 可能无法注入 MAIN world 脚本，因此遇到这类错误时新建标签并在发布结束后关闭。
   */
  private injectableTabId: number | null = null

  async checkAuth(): Promise<AuthResult> {
    try {
      const res = await this.get<{
        data?: { user?: { id: number; screen_name: string; https_avatar_url: string } }
      }>(MEDIA_INFO_URL)
      logger.debug('checkAuth response:', res)
      const user = res.data?.user
      if (user?.id) {
        return {
          isAuthenticated: true,
          userId: String(user.id),
          username: user.screen_name,
          avatar: user.https_avatar_url,
        }
      }
      return { isAuthenticated: false }
    } catch (error) {
      logger.debug('checkAuth: not logged in -', error)
      return { isAuthenticated: false, error: (error as Error).message }
    }
  }

  async publish(article: Article, options?: PublishOptions): Promise<SyncResult> {
    return this.withHeaderRules(this.HEADER_RULES, async () => {
      logger.info('Starting publish...')

      let content = article.html || ''
      content = content.replace(/<figure[^>]*>\s*<\/figure>/gi, '')
      content = content.replace(/\n{3,}/g, '\n\n')

      // 封面与正文图片可能在 CLI 层指向同一张图（同一个 data URI），按源地址缓存避免重复上传
      const uploadedImages = new Map<string, Promise<ImageUploadResult>>()
      const uploadImage = (src: string): Promise<ImageUploadResult> => {
        const pending = uploadedImages.get(src)
        if (pending) return pending
        const request = this.uploadImageByUrl(src)
        uploadedImages.set(src, request)
        return request
      }

      const coverInBody = Boolean(article.cover && content.includes(article.cover))
      let coverUpload: ImageUploadResult | undefined
      if (article.cover) {
        try {
          coverUpload = await uploadImage(article.cover)
        } catch (error) {
          throw new Error(`封面图上传失败: ${(error as Error).message}`)
        }
      }

      content = await this.processImages(content, uploadImage, {
        skipPatterns: ['pstatp.com', 'toutiao.com', 'byteimg.com'],
        onProgress: options?.onImageProgress,
        throwOnError: true,
      })

      content = content.replace(
        /<img\s+([^>]+)>/gi,
        '<div class="pgc-img"><img $1><p class="pgc-img-caption"></p></div>'
      )

      const draftFormData = {
        coverType: coverUpload ? COVER_TYPE_SINGLE : COVER_TYPE_NONE,
      }
      const pgcFeedCovers = coverUpload ? JSON.stringify([this.buildFeedCover(coverUpload, coverInBody)]) : '[]'
      const contentWordCount = content
        .replace(/<[^>]+>/g, '')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&[a-z]+;/gi, '')
        .replace(/\s+/g, '').length

      const extra = JSON.stringify({
        content_source: 100000000402,
        content_word_cnt: contentWordCount,
        is_multi_title: 0,
        sub_titles: [],
        gd_ext: {
          entrance: '',
          from_page: 'publisher_mp',
          enter_from: 'PC',
          device_platform: 'mp',
          is_message: 0,
        },
        info_source: {
          source_type: INFO_SOURCE_SELF_IDEA,
          source_author_uid: '',
          time_format: '',
          position: {},
        },
      })
      const titleId = `${Date.now()}_${Math.random().toString().slice(2, 18)}`
      const debutAuthor = await this.getDebutAuthor()

      const formData = new URLSearchParams()
      formData.append('pgc_id', '0')
      formData.append('source', '29')
      formData.append('extra', extra)
      formData.append('content', content)
      formData.append('title', article.title)
      formData.append(
        'search_creation_info',
        JSON.stringify({ searchTopOne: 0, abstract: '', clue_id: '' })
      )
      formData.append('title_id', titleId)
      formData.append('mp_editor_stat', '{}')
      formData.append('is_refute_rumor', '0')
      formData.append('save', '0')
      formData.append('timer_status', '0')
      formData.append('timer_time', '')
      formData.append('educluecard', '')
      formData.append('draft_form_data', JSON.stringify(draftFormData))
      formData.append('pgc_feed_covers', pgcFeedCovers)
      formData.append('article_ad_type', String(ARTICLE_AD_TYPE_TOUTIAO))
      formData.append('is_fans_article', '0')
      formData.append('govern_forward', '0')
      formData.append('praise', '0')
      formData.append('disable_praise', '0')
      formData.append('tree_plan_article', '0')
      formData.append('activity_tag', '0')
      formData.append('trends_writing_tag', '0')
      // 头条首发（勾选“头条首发”会自动开启原创声明）
      formData.append('claim_exclusive', '1')
      formData.append('claim_origin', '1')
      formData.append('origin_debut_check_pgc_normal', '1')
      formData.append('pgc_debut', '1')
      formData.append('exclusive', '1')
      formData.append('debut_mp', '')
      formData.append('debut_url', '')
      formData.append('debut_author', debutAuthor)

      const res = await this.publishViaContentScript(
        'https://mp.toutiao.com/mp/agw/article/publish?source=mp&type=article&aid=1231',
        formData.toString()
      )
      logger.debug('publish response:', res)

      if (res.err_no !== 0 || !res.data?.pgc_id) {
        throw new Error(`发布失败 (err_no=${res.err_no ?? 'null'}): ${res.message || '无错误信息'}`)
      }

      const draftId = res.data.pgc_id
      const draftUrl = `https://mp.toutiao.com/profile_v4/graphic/publish?pgc_id=${draftId}`
      return this.createResult(true, {
        postId: draftId,
        postUrl: draftUrl,
        draftOnly: options?.draftOnly ?? true,
      })
    })
      .catch((error: Error) => this.createResult(false, { error: error.message }))
      .finally(() => this.closeInjectableTab())
  }

  /**
   * 按头条发布页 cover hook 的 snake_case 结构生成 pgc_feed_covers 条目。
   */
  private buildFeedCover(upload: ImageUploadResult, fromContent: boolean): Record<string, unknown> {
    const uri = String(upload.attrs?.web_uri || '')
    const width = Number(upload.attrs?.img_width || 0)
    const height = Number(upload.attrs?.img_height || 0)
    return {
      id: `${Date.now()}${Math.floor(Math.random() * 100000)}`,
      url: upload.url,
      uri,
      origin_uri: uri,
      thumb_url: upload.url,
      width,
      height,
      thumb_width: width,
      thumb_height: height,
      ic: false,
      ic_uri: '',
      extra: {
        from_content: fromContent ? '1' : '0',
        from_content_uri: fromContent ? uri : '',
      },
    }
  }

  /**
   * 头条首发声明需要作者展示名；读取失败时回退为空字符串，不阻塞草稿创建。
   */
  private async getDebutAuthor(): Promise<string> {
    try {
      const res = await this.get<{
        data?: {
          user?: { screen_name?: string; name?: string }
          media?: { display_name?: string; name?: string }
        }
      }>(MEDIA_INFO_URL)
      return (
        res.data?.media?.display_name ||
        res.data?.media?.name ||
        res.data?.user?.screen_name ||
        res.data?.user?.name ||
        ''
      )
    } catch (error) {
      logger.debug('Failed to read Toutiao author name:', error)
      return ''
    }
  }

  /**
   * 找一个已登录头条且已加载 secsdk 的页面标签；优先使用编辑器页面。
   */
  private async ensureToutiaoTab(): Promise<number> {
    if (!this.runtime.tabs) {
      throw new Error('头条发布需要浏览器 tabs API 支持')
    }

    const editorTabs = await this.runtime.tabs.query('https://mp.toutiao.com/profile_v4/graphic/*')
    if (editorTabs.length > 0 && editorTabs[0].id) {
      return editorTabs[0].id
    }

    const tabs = await this.runtime.tabs.query('https://mp.toutiao.com/*')
    if (tabs.length > 0 && tabs[0].id) {
      return tabs[0].id
    }

    logger.info('No existing tab found, creating new one...')
    const tab = await this.runtime.tabs.create(TOUTIAO_PUBLISH_URL, false)
    await this.runtime.tabs.waitForLoad(tab.id, 30000)
    logger.info('New tab created and loaded:', tab.id)
    return tab.id
  }

  /**
   * 在头条页面 MAIN world 中执行函数。
   * 优先复用已找到的页面；若该标签因 Chrome 重启/扩展重载而无法注入脚本，
   * 则新建专用标签页重试（后续调用复用该标签）。
   */
  private async executeInToutiaoPage<T, A extends unknown[]>(
    func: (...args: A) => T | Promise<T>,
    args: A
  ): Promise<T> {
    const tabs = this.runtime.tabs
    if (!tabs) {
      throw new Error('头条发布需要浏览器 tabs API 支持')
    }

    if (this.injectableTabId !== null) {
      try {
        return await tabs.executeScript(this.injectableTabId, func, args)
      } catch (error) {
        if (!isTabNotInjectableError(error)) throw error
        logger.warn('Dedicated Toutiao tab is unavailable, recreating')
        this.injectableTabId = null
      }
    }

    const existingTabId = await this.ensureToutiaoTab()
    try {
      return await tabs.executeScript(existingTabId, func, args)
    } catch (error) {
      if (!isTabNotInjectableError(error)) throw error
      logger.warn(
        'Existing Toutiao tab is not scriptable, opening a fresh tab:',
        error instanceof Error ? error.message : error
      )
    }

    const freshTab = await tabs.create(TOUTIAO_PUBLISH_URL, false)
    await tabs.waitForLoad(freshTab.id, 30000)
    this.injectableTabId = freshTab.id
    logger.info('Using fresh Toutiao tab:', freshTab.id)
    return await tabs.executeScript(freshTab.id, func, args)
  }

  private async closeInjectableTab(): Promise<void> {
    const tabId = this.injectableTabId
    this.injectableTabId = null
    if (tabId === null || !this.runtime.tabs) return
    try {
      await this.runtime.tabs.remove(tabId)
    } catch (error) {
      logger.debug('Failed to close Toutiao tab:', error)
    }
  }

  /**
   * 在头条页面 MAIN world 中执行表单 POST 发布。
   */
  private async publishViaContentScript(
    url: string,
    body: string
  ): Promise<{
    err_no?: number
    data?: { pgc_id: string }
    message?: string
  }> {
    const result = await this.executeInToutiaoPage(
      async (fetchUrl: string, fetchBody: string) => {
        try {
          const response = await fetch(fetchUrl, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded',
            },
            body: fetchBody,
            credentials: 'include',
          })
          const text = await response.text()
          let data: unknown
          try {
            data = JSON.parse(text)
          } catch {
            return {
              success: false,
              error: `发布响应解析失败 (status=${response.status}): ${text.slice(0, 200)}`,
            }
          }
          return { success: true, data }
        } catch (error) {
          return { success: false, error: error instanceof Error ? error.message : String(error) }
        }
      },
      [url, body]
    )

    if (!result || !result.success) {
      throw new Error(result?.error || '发布请求失败')
    }
    return result.data as { err_no?: number; data?: { pgc_id: string }; message?: string }
  }

  /**
   * 在页面上下文上传图片。
   * 服务端要求 secsdk 注入的 CSRF 头，页面同源的 fetch 才能拿到有效 token。
   */
  async uploadImageByUrl(src: string): Promise<ImageUploadResult> {
    const dataUri = await this.toDataUri(src)

    const result = await this.executeInToutiaoPage(uploadImageInToutiaoPage, [
      dataUri,
      TOUTIAO_UPLOAD_URL,
    ])

    if (!result || !result.ok) {
      throw new Error(result?.error || '图片上传请求失败')
    }
    if (result.status < 200 || result.status >= 300) {
      const preview = result.text.slice(0, 200).replace(/\s+/g, ' ').trim()
      throw new Error(
        `图片上传失败 (status=${result.status}, content-type=${result.contentType}): ${preview}`
      )
    }

    let parsed: {
      code?: number
      message?: string
      data?: {
        image_url?: string
        image_uri?: string
        image_width?: number
        image_height?: number
      }
    }
    try {
      parsed = JSON.parse(result.text)
    } catch {
      const preview = result.text.slice(0, 200).replace(/\s+/g, ' ').trim()
      throw new Error(
        `图片上传响应解析失败 (status=${result.status}, content-type=${result.contentType}): ${preview}`
      )
    }

    logger.debug('Image upload response:', parsed)
    if (parsed.code !== 0 || !parsed.data) {
      throw new Error(parsed.message || '图片上传失败')
    }
    if (!parsed.data.image_url || !parsed.data.image_uri) {
      logger.error('Upload response missing URL:', parsed)
      throw new Error('图片上传返回数据不完整')
    }

    return {
      url: parsed.data.image_url,
      attrs: {
        class: '',
        'ic-uri': '',
        image_type: 'image/png',
        mime_type: '',
        web_uri: parsed.data.image_uri,
        img_width: String(parsed.data.image_width || 0),
        img_height: String(parsed.data.image_height || 0),
      },
    }
  }

  /**
   * 将远程 URL / 本地 data URI 统一为 data URI，避免页面上下文跨域下载图片。
   */
  private async toDataUri(src: string): Promise<string> {
    if (src.startsWith('data:')) {
      return src
    }
    const response = await this.runtime.fetch(src, { credentials: 'include' })
    if (!response.ok) {
      throw new Error(`图片下载失败 (status=${response.status}): ${src}`)
    }
    const blob = await response.blob()
    const bytes = new Uint8Array(await blob.arrayBuffer())
    let binary = ''
    const chunkSize = 0x8000
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode(...Array.from(bytes.subarray(i, i + chunkSize)))
    }
    const mime = blob.type || 'image/jpeg'
    return `data:${mime};base64,${btoa(binary)}`
  }
}
