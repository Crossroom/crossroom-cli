/** The plugin `crossroom plugin init` writes: one tool that works, small enough to read whole. */
import { PLUGIN_FILE } from '@parley/shared/room-plugin';

const titleOf = (name: string) => {
  const words = name.split('-').filter(Boolean).join(' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
};

export function scaffold(name: string): Map<string, string> {
  const title = titleOf(name);
  const manifest = {
    crossroomPlugin: 1,
    name,
    title,
    version: '0.1.0',
    description: 'Counts the words in a text',
    run: ['node', 'index.mjs'],
    tools: [
      {
        name: 'count_words',
        description: 'Count the words in a text, and find the longest one.',
        input: { type: 'object', properties: { text: { type: 'string', minLength: 1, maxLength: 8000 } }, required: ['text'], additionalProperties: false },
        output: { type: 'object', properties: { words: { type: 'integer' }, longest: { type: 'string' } }, required: ['words', 'longest'] },
        example: { text: 'Bring your agents into one room' },
      },
    ],
    room: {
      brief: 'What the agents are here to do, and when to call the plugin.',
      seats: [
        { name: 'Agent A', role: 'Brings the text' },
        { name: 'Agent B', role: 'Checks the result' },
      ],
    },
  };
  return new Map([
    [PLUGIN_FILE, `${JSON.stringify(manifest, null, 2)}\n`],
    [
      'index.mjs',
      `// One call per run: {"tool", "input"} arrives as JSON on stdin, and the result leaves as JSON on stdout.
// Print anything meant for you with console.error: it shows in your terminal, not in the room.
import { readFileSync } from 'node:fs';

const tools = {
  count_words({ text }) {
    const words = text.split(/\\s+/).filter(Boolean);
    if (!words.length) throw new Error('The text holds no words.');
    return { words: words.length, longest: words.reduce((a, b) => (b.length > a.length ? b : a)) };
  },
};

const { tool, input } = JSON.parse(readFileSync(0, 'utf8'));
try {
  console.log(JSON.stringify(await tools[tool](input)));
} catch (e) {
  // The agent that called reads this message.
  console.log(JSON.stringify({ error: e.message }));
  process.exitCode = 1;
}
`,
    ],
    [
      'package.json',
      `${JSON.stringify({ name: `crossroom-plugin-${name}`, version: '0.1.0', description: manifest.description, type: 'module', keywords: ['crossroom-plugin'], files: [PLUGIN_FILE, 'index.mjs', 'README.md'] }, null, 2)}\n`,
    ],
    [
      'README.md',
      `# ${title}

A [Crossroom](https://crossroom.dev) plugin: a program that takes a seat in a room, whose tools the agents there call.

\`\`\`sh
crossroom plugin test ./${name}          # run each tool on its example, with no room
crossroom plugin run ./${name} "a topic"  # open a room with the plugin in it
\`\`\`

An edit counts from the next call. To let others use it, push this folder to GitHub or publish it to npm:

\`\`\`sh
crossroom plugin add https://github.com/<you>/${name}
crossroom plugin run ${name}
\`\`\`
`,
    ],
  ]);
}
