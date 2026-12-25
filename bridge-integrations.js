'use strict';

// Optional Notion/UNOVA delivery for /bridge/entry, isolated for dependency-free tests.
const NOTION_API_URL = 'https://api.notion.com/v1/pages';
const DEFAULT_NOTION_VERSION = '2022-06-28';
const DELIVERY_TIMEOUT_MS = 10_000;
// Conservative decimal interpretation of Notion's documented 500 KB maximum.
const NOTION_MAX_REQUEST_BYTES = 500_000;
class BridgeDeliveryTimeout extends Error {}
class NotionPropertyMappingError extends Error {}

// Upstream responses and transport exceptions can contain private data,
// reflected authorization headers, or internal URLs. Return only bounded
// diagnostics; never cache or relay the raw response body or error message.
function deliveryFailure(error) {
  if (error instanceof BridgeDeliveryTimeout) {
    return { enabled: true, success: false, error: 'Bridge delivery timed out; remote outcome unknown' };
  }
  const status = error?.response?.status;
  if (Number.isInteger(status) && status >= 300 && status <= 599) {
    return { enabled: true, success: false, status, error: 'Bridge delivery rejected by upstream; remote outcome unknown' };
  }
  return { enabled: true, success: false, error: 'Bridge delivery failed; remote outcome unknown' };
}

// Notion caps each text.content at 2,000 characters and each rich-text array at 100.
function notionTextChunks(value) {
  if (typeof value !== 'string') throw new TypeError('Notion text must be a string');
  const chunks = [];
  for (let start = 0; start < value.length;) {
    let end = Math.min(start + 2000, value.length);
    // Keep a UTF-16 surrogate pair together at a chunk boundary.
    if (end < value.length && /[\uD800-\uDBFF]/.test(value[end - 1]) &&
        /[\uDC00-\uDFFF]/.test(value[end])) end--;
    chunks.push(value.slice(start, end));
    if (chunks.length > 100) throw new RangeError('Notion rich-text array exceeds limit');
    start = end;
  }
  return chunks.length ? chunks : [''];
}

function createBridgeIntegrations({
  env = process.env,
  deliveryTimeoutMs = DELIVERY_TIMEOUT_MS,
  post = (...args) => require('axios').post(...args)
} = {}) {
  async function postWithDeadline(url, body, options) {
    const controller = new AbortController();
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new BridgeDeliveryTimeout());
        controller.abort();
      }, deliveryTimeoutMs);
    });
    try {
      return await Promise.race([
        // A redirect can forward private payloads and credentials to an unapproved endpoint.
        post(url, body, { ...options, maxRedirects: 0, signal: controller.signal }),
        deadline
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  const databases = new Map([
    ['memory', env.NOTION_MEMORY_DATABASE_ID],
    ['journal', env.NOTION_JOURNAL_DATABASE_ID]
  ]);
  const resolveNotionConfig = (entryType, overrides = {}) => ({
    token: env.NOTION_TOKEN,
    databaseId: databases.get(entryType) || env.NOTION_DATABASE_ID,
    titleProperty: overrides.titleProperty || env.NOTION_TITLE_PROPERTY || 'Name',
    tagsProperty: overrides.tagsProperty || env.NOTION_TAGS_PROPERTY,
    userProperty: overrides.userProperty || env.NOTION_USER_PROPERTY,
    entryTypeProperty: overrides.entryTypeProperty || env.NOTION_ENTRY_TYPE_PROPERTY,
    version: overrides.version || env.NOTION_VERSION || DEFAULT_NOTION_VERSION
  });
  
  const resolveUnovaConfig = (overrides = {}) => ({
    // Outbound destination and server bearer token are operator-owned.
    webhookUrl: env.UNOVA_WEBHOOK_URL,
    apiKey: env.UNOVA_API_KEY,
    rejectedDestination: Boolean(overrides.webhookUrl && overrides.webhookUrl !== env.UNOVA_WEBHOOK_URL),
    rejectedKey: Boolean(overrides.apiKey && overrides.apiKey !== env.UNOVA_API_KEY),
    eventName: overrides.eventName || env.UNOVA_EVENT_NAME || 'nova.entry.created'
  });
  
  const buildNotionProperties = ({ title, tags, userId, entryType, config }) => {
    const entries = [];
    const used = new Set();
    const add = (key, value) => {
      if (typeof key !== 'string' || !key.trim() || used.has(key)) {
        throw new NotionPropertyMappingError();
      }
      used.add(key);
      entries.push([key, value]);
    };
    add(config.titleProperty, {
      title: notionTextChunks(title).map(content => ({ text: { content } }))
    });
    if (Array.isArray(tags) && tags.length && config.tagsProperty) {
      add(config.tagsProperty, { multi_select: tags.map(tag => ({ name: tag })) });
    }
    if (userId && config.userProperty) {
      add(config.userProperty, {
        rich_text: notionTextChunks(userId).map(content => ({ text: { content } }))
      });
    }
    if (entryType && config.entryTypeProperty) {
      add(config.entryTypeProperty, { select: { name: entryType } });
    }
    // Object.fromEntries defines own data properties, including "__proto__".
    return Object.fromEntries(entries);
  };

  const buildNotionChildren = ({ content }) => {
    if (!content) return [];
    return [
      {
        object: 'block',
        type: 'paragraph',
        paragraph: {
          rich_text: notionTextChunks(content).map(content => ({ type: 'text', text: { content } }))
        }
      }
    ];
  };
  
  const createNotionEntry = async ({ title, content, tags, userId, entryType, overrides = {} }) => {
    // Do not let an API caller borrow the server's Notion integration identity
    // to write into a different database, or inject credentials into the bridge.
    const databaseId = databases.get(entryType) || env.NOTION_DATABASE_ID;
    if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides) ||
        Object.hasOwn(overrides, 'token') ||
        (Object.hasOwn(overrides, 'databaseId') && overrides.databaseId !== databaseId)) {
      return { enabled: false, success: false, error: 'Notion database and token must be configured on the server' };
    }
    const config = resolveNotionConfig(entryType, overrides);
    if (!config.token || !config.databaseId) {
      return { enabled: false };
    }
  
    // Notion multi-select accepts at most 100 options; comma-containing names
    // are not representable. Refuse invalid tags before sending any page write.
    if (config.tagsProperty && tags != null &&
        (!Array.isArray(tags) || tags.length > 100 ||
         Array.from(tags).some(tag => typeof tag !== 'string' ||
           tag.trim().length === 0 || tag.includes(',')))) {
      return { enabled: true, success: false, error: 'Notion tags cannot be represented within multi-select limits; no delivery attempted' };
    }

    let properties, children;
    try {
      properties = buildNotionProperties({ title, tags, userId, entryType, config });
      children = buildNotionChildren({ content });
    } catch (error) {
      if (error instanceof NotionPropertyMappingError) {
        return { enabled: true, success: false, error: 'Notion property mapping invalid or overlapping; no delivery attempted' };
      }
      return { enabled: true, success: false, error: 'Notion text cannot be represented within rich-text limits; no delivery attempted' };
    }
  
    // Measure the complete UTF-8 JSON payload, including escaped characters.
    const body = { parent: { database_id: config.databaseId }, properties, children };
    if (Buffer.byteLength(JSON.stringify(body), 'utf8') > NOTION_MAX_REQUEST_BYTES) {
      return { enabled: true, success: false, error: 'Notion request exceeds payload byte limit; no delivery attempted' };
    }

    try {
      const response = await postWithDeadline(
        NOTION_API_URL,
        body,
        {
          headers: {
            Authorization: `Bearer ${config.token}`,
            'Notion-Version': config.version,
            'Content-Type': 'application/json'
          }
        }
      );
  
      // A resolved transport is not proof that Notion created a page.
      // Missing or malformed identifiers leave delivery ambiguous; do not retry.
      const pageId = response?.data?.id;
      if (typeof pageId !== 'string' || !pageId.length || pageId.trim() !== pageId) {
        return { enabled: true, success: false, error: 'Notion page acknowledgement invalid; remote outcome unknown' };
      }
      return {
        enabled: true,
        success: true,
        pageId,
        url: response.data?.url
      };
    } catch (error) {
      return deliveryFailure(error);
    }
  };
  
  const sendUnovaEvent = async ({ payload, overrides }) => {
    const config = resolveUnovaConfig(overrides);
    if (config.rejectedDestination || config.rejectedKey) {
      return { enabled: false, success: false, error: 'UNOVA webhook URL and API key must be configured on the server' };
    }
    if (!config.webhookUrl) {
      return { enabled: false };
    }
  
    try {
      const response = await postWithDeadline(
        config.webhookUrl,
        {
          event: config.eventName,
          payload
        },
        {
          headers: {
            'Content-Type': 'application/json',
            ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {})
          }
        }
      );
  
      return {
        enabled: true,
        success: true,
        status: response.status
      };
    } catch (error) {
      return deliveryFailure(error);
    }
  };

  return { createNotionEntry, sendUnovaEvent };
}

module.exports = { createBridgeIntegrations, notionTextChunks, NOTION_MAX_REQUEST_BYTES };
