const EXTERNAL_ZH = '(?:联网|上网|上(?:网|网络)上|网上|网络上|互联网上?|外网|外部)';
const SEARCH_VERB_ZH = '(?:搜(?:索|一下|一搜|搜)?|查(?:找|询|一下|一查|查)?|找(?:一下|找)?|检索)';
const PERMISSION_VERB_ZH = '(?:允许|准许|批准|授权|许可|同意|放行|开启|打开|启用|开放|给(?:你|您)(?:开|放|予)?)';
const LEAD_ZH = '(?:(?:请|麻烦|能否|可以|能不能|能|可否|帮我|帮忙|替我|给我|请你|你能|你可以|我想|我需要|我(?:已|也)?(?:允许|同意|授权|准许)(?:你)?|允许你|授权你|现在|再|也|并且|并|继续|为我|一下|在|从|去|到|上|使用|用|让你)\\s*)*';

/** Only the current user's direct request or explicit permission grant can enable web access. Ambiguity stays offline. */
export function requestsWebSearch(question: string): boolean {
  const text = question.normalize('NFKC')
    .replace(/```[\s\S]*?(?:```|$)|`[^`]*(?:`|$)/g, ' ')
    .replace(/^[ \t]*>.*$/gm, ' ')
    .replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"|'[^'\n]*'/g, ' ')
    .trim();
  // An explicit denial wins, including a denial or revocation later in the same message.
  if (new RegExp(`(?:不要|不必|无需|不用|别|禁止|不允许|不准|不同意|不需要|关闭|禁用|停用).{0,24}(?:搜|查|${EXTERNAL_ZH}|权限)|不(?:联网|上网|搜索)|(?:do\\s+not|don't|never|without|no|disallow|disable|deny|not\\s+(?:allow\\w*|permit\\w*|authoriz\\w*)|(?:may|can)\\s+not)\\b.{0,35}\\b(?:search|browse|web|internet|external|online)`, 'i').test(text)) return false;
  // Explanations, translations, hypotheticals, and capability/billing inquiries keep search off.
  if (new RegExp(`(?:解释|翻译|分析|举例|假设|如果).{0,24}(?:${EXTERNAL_ZH}|外部搜索|网络搜索)|${EXTERNAL_ZH}(?:搜索|检索)?(?:工具|功能|能力|权限)?\\s*(?:是什么|什么意思|如何|怎么|会怎样|有用吗)|\\b(?:explain|translate|define|what\\s+(?:is|does|if)|if)\\b.{0,30}\\b(?:web\\s*search|search\\s+the\\s+web|browse|external\\s+search)`, 'i').test(text)) return false;
  if (/(?:联网|外网|网络|网上|外部)(?:搜索|检索)(?:是否|会不会|会|的|有什么|能做|时|是)|(?:联网|外网|网络|网上|外部)(?:搜索|检索)?(?:工具|功能|能力|权限)(?:有什么|怎么样|怎么用|如何|收费|是谁|是不是|有没有|是否|默认)|(?:搜索|查找)外部(?:资源|资料)的(?:功能|意思)|\b(?:search (?:the )?web|web search)\s+(?:means|is|costs|works|requires)\b/i.test(text)) return false;
  if (new RegExp(`${EXTERNAL_ZH}(?:搜索|检索)?(?:工具|功能|能力|权限)?\\s*(?:能用|打开了?|启用了?|开了?)?(?:吗|么|嘛)[？?]?$`).test(text)) return false;
  if (/^\s*(?:can|could|do|does|are|is|am)\b[^.?!\n]*\b(?:allowed|permitted|authorized|enable|use)\b[^.?!\n]*\b(?:web\s*search|search\s+(?:the\s+)?web|external\s+search|internet)\s*\??\s*$/i.test(text)) return false;

  const actionZh = new RegExp(
    `^${LEAD_ZH}(?:${EXTERNAL_ZH}(?:帮我|帮忙|进行|来|再)?${SEARCH_VERB_ZH}|${SEARCH_VERB_ZH}(?:一下|一些|相关的?|有关)?(?:外部|网络|网上|互联网|外网|在线|网页)|(?:google|bing|百度)(?:一下|搜索|查找))`,
    'i',
  );
  const authZh = new RegExp(
    `(?:(?:(?:我|现在|这里|本轮|本次)?\\s*${PERMISSION_VERB_ZH}|(?:你|您)?(?:可以|可直接)(?:去|来|使用|用))\\s*(?:你|您|agent|助手|模型|系统|去|来|使用|用|进行|开展|调用|访问)?\\s*(?:的)?\\s*${EXTERNAL_ZH}(?:的)?(?:${SEARCH_VERB_ZH}|资料|资源|工具|功能|能力|权限)?|(?:使用|用)${EXTERNAL_ZH}(?:的)?(?:搜索|检索)?权限)`,
    'i',
  );
  const actionEn = /^(?:(?:please|can you|could you|would you|will you|i want you to|i need you to|also|now|then)\s+)*(?:(?:search|browse|look up|check|find)\s+(?:on\s+)?(?:the\s+)?(?:web|internet|online|external\s+(?:sources|resources))\b|(?:search|look up|find)\s+.{1,100}\s+(?:on\s+the\s+(?:web|internet)|online)\b|(?:google)\s+\S)/i;
  const authEn = /\b(?:i\s+(?:allow|permit|authorize|consent)|allow\s+you|grant|enable|unlock)\b.{0,24}\b(?:web\s*search|search\s+(?:the\s+)?web|online\s*search|external\s*(?:web\s*)?search|internet|browse)|\byou\s+(?:may|can)\s+(?:now\s+)?(?:search\s+(?:the\s+)?web|use\s+(?:web|online|external)\s*(?:web\s*)?search|browse\s+(?:the\s+)?web|search\s+online)\b/i;

  return text.split(/[\n。！？!?；;，,]/).some(part => {
    const sentence = part.trim();
    return Boolean(sentence) && (actionZh.test(sentence) || authZh.test(sentence) || actionEn.test(sentence) || authEn.test(sentence));
  });
}
