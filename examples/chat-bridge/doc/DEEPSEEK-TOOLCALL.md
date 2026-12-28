# DeepSeek tool-call markup

How DeepSeek models write a tool call as raw text, what we have seen leak
through a provider, and what our parsers do with it. Collected 2026-12-28.

`｜` below is U+FF5C (fullwidth vertical bar), `▁` is U+2581. A terminal draws
`｜` two columns wide, so it looks like `| |` with gaps.

## At a glance

| Models | Format | Block | Arguments |
|---|---|---|---|
| V4 (Flash, Pro) | DSML | `<｜DSML｜tool_calls>` | one `parameter` tag each |
| V3.2 | DSML | `<｜DSML｜function_calls>` | one `parameter` tag each |
| V3.1 | special tokens | `<｜tool▁calls▁begin｜>` | raw JSON |
| R1-0528, V3 | special tokens | `<｜tool▁calls▁begin｜>` | JSON in a ` ```json ` fence |

## What we saw leak (deepseek-v4-flash)

Seen in a phalanx session, on replies routed to `electronhub/deepseek-v4-flash`.
The call arrived as reply text, not in `tool_calls`:

```
<｜｜DSML｜｜ calls>
<｜｜DSML｜｜ invoke name="grep">
<｜｜DSML｜｜ parameter name="pattern" string="true">IsWhite</｜｜DSML｜｜ parameter>
<｜｜DSML｜｜ parameter name="path" string="true">.</｜｜DSML｜｜ parameter>
</｜｜DSML｜｜ invoke>
</｜｜DSML｜｜ calls>
```

It differs from the published V4 format in three ways:

| | published | seen |
|---|---|---|
| bars around `DSML` | one | two |
| between mark and tag name | nothing | a space |
| block name | `tool_calls` | `calls` |

The reply also began with four newlines. Why it differs is not known.

A later reply of the same session had native `tool_calls` and left
`<>` ... `</>` in its text. That may be what remains of a wrapper after a
provider's parser ran; not verified.

## Effects of an unparsed call

- nothing runs, and the reply looks like a finished answer
- a harness that nudges ("task not marked done") only gets the same text again
- history now holds markup the model may copy

## DeepSeek V4

Special tokens (`encoding_dsv4.py`):

| Token | Use |
|---|---|
| `｜DSML｜` | mark inside every tool tag |
| `<｜begin▁of▁sentence｜>`, `<｜end▁of▁sentence｜>` | BOS, EOS |
| `<｜User｜>`, `<｜Assistant｜>`, `<｜latest_reminder｜>` | roles |
| `<think>`, `</think>` | reasoning |

A call block, written after `\n\n`:

```
<｜DSML｜tool_calls>
<｜DSML｜invoke name="get_weather">
<｜DSML｜parameter name="city" string="true">Bern</｜DSML｜parameter>
<｜DSML｜parameter name="days" string="false">3</｜DSML｜parameter>
</｜DSML｜invoke>
</｜DSML｜tool_calls>
```

- `string="true"`: the value is the text as it is, no quotes or escapes
- `string="false"`: the value is JSON (number, boolean, array, object)
- a parameter name given twice is an error

Results go in a **user** turn (there is no `tool` role), one
`<tool_result>...</tool_result>` each, joined with `\n\n`, in the order of
the calls.

Tool schemas: the encoder appends a `## Tools` section to the system (or
developer) message with the instructions, then `### Available Tool Schemas`,
one JSON object per line.

Reasoning: an assistant turn is `reasoning</think>content` plus the calls. In
thinking mode the generation prompt ends with `<｜Assistant｜><think>`, in chat
mode with `<｜Assistant｜></think>`. With tools present, earlier reasoning is
kept.

The reference parser is strict: it raises on any format error and does not
repair malformed output.

## DeepSeek V3.2

As V4, except:

- the block is `<｜DSML｜function_calls>`
- schemas sit in `<functions>...</functions>`
- results are `<function_results>` with one `<result>...</result>` per call

## V3.1, R1-0528, V3

Shared tokens: `<｜tool▁calls▁begin｜>`, `<｜tool▁calls▁end｜>`,
`<｜tool▁call▁begin｜>`, `<｜tool▁call▁end｜>`, `<｜tool▁sep｜>`,
`<｜tool▁output▁begin｜>`, `<｜tool▁output▁end｜>`.
R1-0528 and V3 also wrap results in `<｜tool▁outputs▁begin｜>` ...
`<｜tool▁outputs▁end｜>`.

V3.1:

```
<｜tool▁calls▁begin｜><｜tool▁call▁begin｜>NAME<｜tool▁sep｜>{"a":1}<｜tool▁call▁end｜><｜tool▁calls▁end｜>
```

R1-0528:

````
<｜tool▁calls▁begin｜><｜tool▁call▁begin｜>function<｜tool▁sep｜>NAME
```json
{"a":1}
```<｜tool▁call▁end｜><｜tool▁calls▁end｜>
````

None of these chat templates injects tool schemas; the server or the caller's
system prompt has to.

## Our parsers

| Parser | DSML |
|---|---|
| phalanx `lib/clients/text-tool-calls.js` | reads it, spaced and `calls` forms included (commit `c2eb641`) |
| phalanx `lib/reply-trim.js` `CALL_MARK` | recognises the start of such a call |
| chat-bridge `tool-calls.js` | reads it, any number of bars, spaced or not; the wrapper is ignored |

Neither reads the V3.1/R1 special-token form.

A tolerant parser should:

1. drop the mark with any number of bars and the space after it
2. accept `tool_calls`, `function_calls` and `calls` as the wrapper
3. take `string="true"` values as text, others as JSON
4. run only tools that were offered

## Sources

DeepSeek's own files on Hugging Face:

- [V4 encoding README](https://huggingface.co/deepseek-ai/DeepSeek-V4-Flash/raw/main/encoding/README.md),
  [encoding_dsv4.py](https://huggingface.co/deepseek-ai/DeepSeek-V4-Flash/raw/main/encoding/encoding_dsv4.py)
- [encoding_dsv32.py](https://huggingface.co/deepseek-ai/DeepSeek-V3.2/raw/main/encoding/encoding_dsv32.py)
- chat templates: [V3.1](https://huggingface.co/deepseek-ai/DeepSeek-V3.1/raw/main/tokenizer_config.json),
  [R1-0528](https://huggingface.co/deepseek-ai/DeepSeek-R1-0528/raw/main/tokenizer_config.json),
  [V3](https://huggingface.co/deepseek-ai/DeepSeek-V3/raw/main/tokenizer_config.json)

Inference servers, from a web search only (pages not read):

- [vLLM deepseekv32 tool parser](https://docs.vllm.ai/en/latest/api/vllm/tool_parsers/deepseekv32_tool_parser/)
- [Dynamo tool-call parsing](https://docs.dynamo.nvidia.com/dynamo/dev/parsing/tool-call-parsing.md):
  lists the parser names per server
- [a patch write-up for vLLM issues 48931 and 51914](https://gist.github.com/rasatpetabit/c66923a17305f04b2544f952ab8f50cb)
