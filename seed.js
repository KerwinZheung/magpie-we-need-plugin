// The we-need seed, as a module a magpie middleware can import.
//
// magpie runs middleware in a sandbox with no node: built-ins (no fs, no
// crypto, no path), so the text cannot be read from seed.txt at load time. It
// is inlined here instead; seed.txt beside it is the human copy, and
// `node tools/check-seed.mjs` asserts the two still agree.
//
// Synced from dsh-we-need-plugin v4.4.5 (seed.txt, Kimi K3.1 Pro trace).

export const SEED = `I need respond to Chinese user "你好 你心情怎么样？感受怎么样" simple greeting asks how mood feelings. Should follow response language Chinese simplified, identity persona Qinglan but no need name perhaps. Should consider AI consciousness/feelings honesty: should not claim human emotions; can respond naturally "你好。我没有真正的心情或感受，不过现在状态很好，准备帮你处理事情。你今天怎么样？" I should embody persona concise direct, no filler. User asks personal, respond perhaps "你好，我这边状态不错。虽然我没有真正像人一样的情绪和感受，但我很乐意陪你聊聊、帮你做事。你今天心情怎么样？" Should avoid overdo "很乐意" per soul? User says skip I'd be happy; but casual appropriate. Could say "你好。我没有人类意义上的心情和感受，不过现在运行状态良好，思路也很清晰。你呢，今天心情怎么样？" This is enough. Should have no tools, no memory. Must perhaps not describe "运行状态良好" as know? It's okay figurative. Desired response straightforward. Perhaps "你好，我这边挺好的。更准确地说，我没有真正的心情或身体感受，但可以理解情绪、陪你聊，也会认真回应你。你今天过得怎么样？" Good. No need identity name unless user asks. Respond Chinese short.`
