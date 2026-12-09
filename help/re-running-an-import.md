---
title: Re-running an import
summary: What happens when you import the same export twice, a newer export, or after cancelling
tags: [import, google, takeout, duplicates, skipped, cancel]
order: 30
---

You can run the importer as many times as you like. It never creates a second copy of something it already imported, so it is safe to re-run after a cancel, after an error, or with a newer export of the same Google account.

## Items that already exist are skipped

Before writing each item, the importer looks for a matching one in TinyCld:

- **Contacts** by the contact's Google identifier, otherwise by email address, otherwise by first and last name. A contact with only one name, such as a company, is matched on its name and phone number.
- **Calendar events** by the event's identifier within the same calendar, otherwise by title and start time; **calendars** by name.
- **Mail** by each message's message id, in the same mailbox. When some messages of a thread were imported before, the rest are added to that thread, not to a new one.
- **Drive** files and folders by name within the same folder.

A match counts as **skipped** on the progress card and in the completion summary. Only items with no match are written, so a second run of the same archive reports everything skipped and nothing imported.

## Skipped means unchanged

A skipped item is **left exactly as it is** in TinyCld. If you edited an imported contact, moved a Drive file, or changed an event after the first import, a re-run does not overwrite your changes — and it also does not pick up changes made on the Google side since. The importer adds what is new; it never updates. There are two exceptions:

- **Conversation summary.** If a conversation has no summary line in the message list, the importer sets it from the conversation's first message. This occurs when that message is imported, or on a re-run that finds that message already imported.
- **Images in a message body.** If a message was imported without the images placed inside its body — by version 0.3.9 or earlier of the importer, or when the failed items list said *Inline images could not be linked* or *could not be added* — a re-run adds and links those images so they show in its body. The re-run adds the images to the message's attachments.

Two image problems cannot be fixed by running the import again, and each is named in the failed items list only once, on the first re-run that meets it:

- A message holds at most 20 attachments. An image that does not fit in a message that already has 20 is left out.
- An image with the same file name as another file that the earlier import stored for the message is left out, because the importer cannot tell which stored file is the image.

Other problems in the list, such as *could not be added*, *could not be linked*, *could not be set* or *could not be checked*, came from a failed request. They are named again on each run that still fails, and a later run can fix them. If it said *The thread summary could not be set*, a re-run sets the summary line that the conversation shows in the message list.

## Picking up after a cancel or a partial run

If you cancelled, hit the size limit, or lost the connection, simply run the import again with the same files. Everything written the first time is skipped and the run continues with what was missing. This is also how to import a large export in stages: select some of the numbered parts, import, then **Import more files** with the rest — see [Importing from Google](help://google-takeout-import:importing-from-google).

## Services that are greyed out

A service row is disabled when its package is not installed on this server, even if the archive contains that data. Once the package is installed, select the same files again and the row becomes available; the other services are skipped as already imported.

Mail is also greyed out until you have a mailbox — create or join one in [Settings → Mailboxes](help://mail:mailboxes).
