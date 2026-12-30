# Image generation and editing (Gemini, NanoBanana)

`chat-bridge image` drives the image tool of a site's chat page. Only gemini has it.

    chat-bridge image PROMPT-FILE OUT           new chat, "create image" tool, send, save the result
    chat-bridge image-get OUT                   save the newest image of OUT's chat again (no quota)
    chat-bridge image-edit PROMPT-FILE OUT      re-prompt the whole image in the editor of OUT's chat
    chat-bridge image-edit PROMPT-FILE OUT --region X,Y,W,H
                                                re-prompt one region, in fractions 0..1 of the image

Rules:
- OUT is a path without or with extension; the extension follows the type of the downloaded file.
  Nothing is ever overwritten: a taken name gets -2, -3, ...
- OUT.json (beside the image, without its extension) records the chat URL and every version with its
  prompt, so an image can be edited later.
- The image quota is a few per day: nothing is sent unless the "create image" tag is in the prompt box
  and the box holds the whole prompt; a sent prompt is never sent again.
- The commands run in their own process and tab of the bridge's browser, not through a running serve.
- The full-size file is what the page's own download button gives, not the preview shown in the chat.

Editor: whole-image edit types into the editor's prompt field; a region is a lasso drawn with the "select" tool,
after the editor has listed the objects it found, which opens a prompt field of its own.

Open: no edit has been sent yet, so how the new version shows up (waited for: another picture, undo enabled
or another reply) is unverified. Downloads here are 1344x756, whatever size the prompt asks for.
