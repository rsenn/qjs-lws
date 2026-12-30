# Image generation and editing (Gemini, NanoBanana)

`chat-bridge image` drives the image tool of a site's chat page. Only gemini has it.

    chat-bridge image PROMPT-FILE OUT           new chat, "create image" tool, send, save the result
    chat-bridge image-get OUT                   save the newest image of OUT's chat again (no quota)
    chat-bridge image-edit PROMPT-FILE OUT      re-prompt the whole image in the editor of OUT's chat
    chat-bridge image-edit PROMPT-FILE OUT --region X,Y,W,H
                                                re-prompt one region, in fractions 0..1 of the image
    ... --ref FILE[,FILE]                       style reference images for image and image-edit

Rules:
- OUT is a path without or with extension; the extension follows the type of the downloaded file.
  Nothing is ever overwritten: a taken name gets -2, -3, ...
- OUT.json (beside the image, without its extension) records the chat URL and every version with its
  prompt, so an image can be edited later.
- The image quota is a few per day: nothing is sent unless the "create image" tag is in the prompt box
  and the box holds the whole prompt; a sent prompt is never sent again.
- The commands run in their own process and tab of the bridge's browser, not through a running serve.
- The full-size file is what the page's own download button gives, not the preview shown in the chat.

Reference images are attached to the prompt box of the new chat, or to the editor's own prompt field, which
takes them for a whole-image edit and for a region alike.

## Ownership (decided 2026-12-30)

Every image chat-bridge makes is its own to keep, whatever happens to the file the caller got.

- The store is `$XDG_DATA_HOME/chat-bridge/images` (default `~/.local/share/...`), not a cache.
- `owned/<chat id>/record.json` per chat: site, chat URL, prompt, the record file beside the caller's image and
  every version (own copy of the picture, prompt, region, own copies of the references, date).
- The chat is claimed as soon as it has an address, before the download: a picture that could not be saved
  is still known and `image-get` fetches it.
- The same bytes as the newest version (a repeated `image-get`) add no version.
- A chat that holds an image is never deleted: `Chats.delete` refuses it, `force` or not. Nothing in the
  bridge deletes chats by itself; `chats forget` and `DELETE /v1/conversations` drop local records only and
  do not touch the store.
- Known gap: the prompt of an edit whose download failed is not recorded.

## The editor

A whole-image edit types into the editor's prompt field; a region is a lasso drawn with the "select" tool,
after the editor has listed the objects it found, which opens a prompt field of its own. (Verified live
2026-12-30: region edit with a reference image.)

- The edit is no turn of the chat. The chat keeps showing the original; the edited pictures are the redo history
  of the editor, which loads about 2 s after it opens. So after opening the editor the bridge presses redo to
  the end, for `image-get` and for the next edit.
- An edit is finished when the editor shows another picture that stays; its `loading-overlay` elements remain
  in the page and say nothing.

The site picks the size (seen: 1344x756 for a wide picture, 1024x1024 for a square one), whatever the prompt asks for.
Verified live 2026-12-30: generation with a reference image and a whole-image edit with a reference through the
API, a region edit with a reference from the command line.

## OpenAI API (serve)

The model is `gemini-image`. It follows the OpenAI Images API, so any client of an image model works.

- `POST /v1/images/generations` (JSON): `prompt`, `response_format` `b64_json` (default) or `url`.
  Reference images: `image`, one data: URL or a list (an extension, the standard has no field for them).
- `POST /v1/images/edits` (multipart/form-data as the standard says, or the same fields as JSON with data:
  URLs): `image` (the first is the one to edit, further ones are style references), `prompt`, `mask`
  (PNG, its transparent pixels are the region; their bounding box is what gets lassoed), `response_format`.
  An image this bridge made (known by its content) is edited in the editor of its own chat. Any other image
  is attached to a new chat with the image tool, which cannot take a mask.
- `n` above 1 and unknown models are refused; `size` and `quality` are ignored, the site picks them.
- `url` results are `GET /v1/images/files/NAME`, kept with the record of their chat in
  the store.
- `POST /v1/chat/completions` with model `gemini-image`, for clients that only chat (phalanx): the last user
  message is the prompt, its image_url parts are references. The answer is a markdown image link to the
  `url` result, never the data (it would fill the client's context). A follow-up in the same conversation
  edits the picture of the last answer that had one. System messages and tools are ignored.
- One image job at a time; the quota is the site's, a refusal is a 429 as for chats. A request is never
  sent to the page twice.

## Journal, queries and surgical edits (decided 2026-12-30)

An image is its chat (id = chat id); its versions are numbered from 1, each with its parent.

Journal: one `ops/<op>.json` in the store per operation (`generate`, `edit`, `region-edit`, `refetch`),
written before anything is done on the page, so a refusal or a failed download keeps its prompt: image,
parent, prompt, region asked for, box lassoed (page pixels), mask and reference copies, status (`pending`,
`sent` = quota spent, `done`, `failed`), error, version made, times. A version has parent, operation,
width, height, sha256. Records from before the journal get parent, size and hash when read.

Queries (serve), all GET under /v1:

- `/images` (filters `since`, `until` ISO dates, `chat`, `q` in a prompt)
- `/images/{id}`: versions and operations; `/images/{id}/versions/{n}`
- `/images/{id}/versions/{n}/file` (`?composite=1`), `/images/{id}/versions/{n}/refs/{i}`
- `/images/operations` (filter `status`), with those that never got a chat

Surgical edits, `POST /v1/images/edits`:

- `image_id` and optional `version` (default newest) name the image instead of its bytes; `image` entries
  are then references. `region` "x,y,w,h" in fractions, or `mask`.
- The page's editor starts from the newest version only. A whole edit of an older one attaches it to a new
  chat (parent recorded). A region edit of an older one is refused, `version_not_editable`: whether the
  editor takes an edit after undo is unverified.
- `composite: true` (needs a region): the model may repaint outside the region, so the region of the result
  is put onto the parent in the page and returned as PNG; every other pixel is the parent's. The raw result
  is kept too. `changed_outside` is the fraction of outside pixels the model changed by more than 24 in a
  channel. The next composite uses the parent's composite as its base. The editor itself keeps working on the
  raw result.
- Answers carry `id` and `version` beside `b64_json` or `url`.
