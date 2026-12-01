
// com.tumblr - shared

async function performAction(actionId, item, actionValue) {
    // Post fields live in item.metadata; older items stored them as a JSON string under the action value — fall
    // back for those. The host always passes `metadata` (an empty `{}` on an older item), so test for the id rather
    // than the bag.
    let metadata = item.metadata;
    if (metadata?.id == null) {
        const legacy = actionValue;
        if (legacy) { metadata = JSON.parse(legacy); }
    }

    let blogName = getItem("blogName");
    if (blogName == null) {
        blogName = getBlogName(await getUserInfo());
        setItem("blogName", blogName);
    }

    const parameters = JSON.stringify({ id: metadata.id, reblog_key: metadata.reblog_key });
    if (actionId == "like") {
        const url = `${site}/v2/user/like`;
        const jsonObject = await sendAction(url, parameters);
        if (jsonObject?.meta?.status == 200) {
            item.actions.delete("like");
            item.actions.add("unlike");
            return item;
        }
        throw new Error(`Like failed with ${jsonObject?.meta?.status}`);
    }
    else if (actionId == "unlike") {
        const url = `${site}/v2/user/unlike`;
        const jsonObject = await sendAction(url, parameters);
        if (jsonObject?.meta?.status == 200) {
            item.actions.delete("unlike");
            item.actions.add("like");
            return item;
        }
        throw new Error(`Unlike failed with ${jsonObject?.meta?.status}`);
    }
    else if (actionId == "reblog") {
        const url = `${site}/v2/blog/${blogName}/post/reblog`;
        const jsonObject = await sendAction(url, parameters);
        if (jsonObject?.meta?.status == 201) {
            item.actions.delete("reblog");
            item.actions.add("unreblog");
            return item;
        }
        throw new Error(`Reblog failed with ${jsonObject?.meta?.status}`);
    }
    else if (actionId == "unreblog") {
        // the unreblog action is ignored (the post needs to be removed on the Tumblr site)
        return;
    }
    else if (actionId == "replies" || actionId == "repliesSeen") {
        // Replies are comments on the post itself: they never enter a reblog trail, so the notes are the only place to
        // read them. The post already shows its whole trail, so the thread is the post and then its replies.
        // `conversation` mode leaves likes and plain reblogs out; it also returns reblogs with comments, skipped here.
        const notesUrl = `${site}/v2/blog/${metadata.blog_name}/notes?id=${metadata.id}&mode=conversation`;
        const extraHeaders = { "content-type": "application/json; charset=utf8", "accept": "application/json" };
        const notesJson = await fetch(notesUrl, { headers: extraHeaders }).json();
        const replies = (notesJson.response?.notes ?? []).filter((note) => note.type == "reply").map(postForReply);
        return [item, ...replies.reverse()]; // notes arrive newest first; a thread reads oldest first
    }
    else {
        throw new Error(`actionId "${actionId}" not implemented`);
    }
}

async function sendAction(url, parameters) {
    const extraHeaders = { "content-type": "application/json; charset=utf8", "accept": "application/json" };
    const response = await fetch.post(url, { body: parameters, headers: extraHeaders }).response();
    if (response.status == 401) {
        raiseAuthorizationUpdate();
        throw new Error("Tumblr authorization is invalid");
    }
    else {
        return await response.json();
    }
}

function raiseAuthorizationUpdate() {
    const blogName = getItem("blogName");
    raiseCondition("authorize", "Authorization needs update", `Tumblr feed **${blogName}** needs to be reauthorized to use actions.`)
}

async function getUserInfo() {
    const jsonObject = await fetch(site + "/v2/user/info").json();
    return jsonObject.response.user;
}

function getBlogName(user) {
    const blogs = user.blogs;
    const blog = blogs[0];
    return blog.name;
}

function postForReply(note) {
    let identity = Identity.createWithName(note.blog_name);
    identity.uri = note.blog_url;
    if (note.avatar_url != null) {
        identity.avatar = note.avatar_url["64"] ?? note.avatar_url["128"];
    }

    let text = note.reply_text ?? "";
    if (note.formatting != null && note.formatting.length > 0) {
        text = formatText(text, note.formatting);
    }

    const date = new Date(note.timestamp * 1000); // timestamp is seconds since the epoch, convert to milliseconds
    const post = Item.createWithUriDate(`${note.blog_url}?${note.timestamp}`, date);
    post.body = `<p>${text}</p>`;
    post.author = identity;
    return post;
}

async function postForElement(element) {
    try {
        const blogName = element.blog.name;
        const postId = element.id_string;
		
        const postUrl = `${site}/v2/blog/${blogName}/posts/${postId}`;
        const extraHeaders = { "content-type": "application/json; charset=utf8", "accept": "application/json" };
        const json = await fetch(postUrl, { headers: extraHeaders }).json();
        const item = json.response;
        let post = postForItem(item);
		
        return post;
    }
    catch (error) {
        console.log(`postForElement: error = ${error}`);
        if (! element.community.is_member) {
            throw new Error("You are no longer a member of this community. Join it on Tumblr.");
        }
    }

    return null;
}

function postForItem(item) {
    if (item.type != "blocks") {
        return null;
    }
	
    let isReblog = false;
    if (item.parent_post_url != null) {
        isReblog = true;
    }
    if (isReblog && includeReblogs != "on") {
        return null;
    }
	
    const blogName = getItem("blogName");

    const date = new Date(item.timestamp * 1000); // timestamp is seconds since the epoch, convert to milliseconds

    let contentUrl = item.post_url;
    let contentItem = item;
    let contentBlocks = contentItem.content;
    let contentLayouts = contentItem.layout;
	
    let isReblogged = false;
    let isLiked = item.liked;
	
    let originalId = item.id_string;
    let originalBlogName = item.blog_name;
	
    let annotation = null;
    if (isReblog) {
        if (item.trail != null && item.trail.length > 0) {
            let trailOrigin = item.trail[0];
			
            if (trailOrigin.post != null) { // not a broken blog
                originalId = trailOrigin.post.id;
                originalBlogName = trailOrigin.blog.name;
            }
			
            const itemBlog = item.blog;
            const itemBlogName = itemBlog.name;

            if (itemBlogName == blogName) {
                const text = "Reblogged by you";
                annotation = Annotation.createWithText(text);
                annotation.icon = "https://api.tumblr.com/v2/blog/" + blogName + "/avatar/96";

                isReblogged = true;
            }
            else {
                if (itemBlogName.startsWith("@@")) {
                    const authorBlog = item.author_blog;
                    const communityTitle = item.community.title;

                    const text = `${authorBlog.name} reblogged to ${communityTitle}`;
                    annotation = Annotation.createWithText(text);
                    annotation.icon = "https://api.tumblr.com/v2/blog/" + authorBlog.name + "/avatar/96";
                    annotation.uri = authorBlog.url;
                }
                else {
                    const text = "Reblogged by " + itemBlogName;
                    annotation = Annotation.createWithText(text);
                    annotation.icon = "https://api.tumblr.com/v2/blog/" + itemBlog.name + "/avatar/96";
                    annotation.uri = item.post_url;
                }
            }
			
            contentItem = trailOrigin;
            contentBlocks = contentItem.content;
            contentLayouts = contentItem.layout;
			
            if (itemBlog.name == blogName) {
                isReblog = true;
            }
			
// 			if (contentItem.blog.url != null && contentItem.post.id != null) {
// 				contentUrl = contentItem.blog.url + "/" + contentItem.post.id;
// 			}
    }
    }
	
    let identity = null;
    if (contentItem.blog != null) {
        const blog = contentItem.blog;
        if (blog.name.startsWith("@@")) {
            // community post
            const blogName = item.author;
            const communityTitle = item.community.title;
// 			let postId = element.reblogged_from_id ?? element.id_string;
// 			if (element.trail != null && element.trail.length > 0) {
// 				let trailOrigin = element.trail[0];
// 				if (trailOrigin.blog.active) {
// 					postId = trailOrigin.post.id;
// 					blogName = trailOrigin.blog.name;
// 				}
// 			}
// 			const text = `${blogName} posted in ${communityTitle}`;
// 			annotation = Annotation.createWithText(text);
// 			annotation.icon = "https://api.tumblr.com/v2/blog/" + blogName + "/avatar/96";
// 			annotation.uri = item.author_blog.url;

    const text = `Posted in ${communityTitle}`;
    annotation = Annotation.createWithText(text);
    //annotation.icon = "https://api.tumblr.com/v2/blog/" + blogName + "/avatar/96";
    //annotation.uri = item.author_blog.url;

    const blog = item.author_blog;
    identity = Identity.createWithName(blog.name);
    identity.uri = blog.url;
    identity.username = blog.title;
    if (blog.avatar != null && blog.avatar.length > 0) {
        identity.avatar = blog.avatar[0].url;
    }
    else {
        identity.avatar = "https://api.tumblr.com/v2/blog/" + blog.name + "/avatar/96";
    }
    }
    else {
        // blog post
        identity = Identity.createWithName(blog.name);
        identity.uri = blog.url;
        identity.username = blog.title;
        if (blog.avatar != null && blog.avatar.length > 0) {
            identity.avatar = blog.avatar[0].url;
        }
        else {
            identity.avatar = "https://api.tumblr.com/v2/blog/" + blog.name + "/avatar/96";
        }
    }
    }
    else {
        if (contentItem.broken_blog_name != null) {
            identity = Identity.createWithName(contentItem.broken_blog_name);
            identity.avatar = "https://api.tumblr.com/v2/blog/" + contentItem.broken_blog_name + "/avatar/96";
        }
        else {
            console.log(`**** no blog for '${item.summary}' ${item.post_url}`);
        }
    }
	
    let contentResults = processContentBlocks(contentBlocks, contentLayouts);
    let body = contentResults[0];
    let attachments = contentResults[1];

    // A reblog reads the way Tumblr shows it: the original post, then each later trail entry (oldest first; only
    // rebloggers who added something have one), then what this reblogger added. Each addition is headed by its blog.
    if (contentItem !== item) {
        const additions = item.trail.slice(1).map((entry) => ({ name: entry.blog?.name ?? entry.broken_blog_name, content: entry.content, layout: entry.layout }));
        const reblogger = item.author_blog ?? item.blog; // a community reblog's blog is the community; author_blog is the person
        additions.push({ name: reblogger.name, content: item.content, layout: item.layout });
        for (const addition of additions) {
            if (addition.content == null || addition.content.length == 0) {
                continue;
            }
            const [additionBody, additionAttachments] = processContentBlocks(addition.content, addition.layout ?? []);
            // Plain bold, not a link: a link is drawn like a mention and stops reading as a heading. It leads the first
            // paragraph, taking any images that open the addition in with it: the timeline drops them from the text,
            // leaving "name: caption", and the detail view draws each <img> as a block between the two. Before
            // anything else (an ask) it stands on its own.
            const heading = `<strong>${escapeHTML(addition.name ?? "")}:</strong>`;
            const opening = additionBody.match(/^((?:<img[^>]*>)*)<p>/);
            body += opening != null ? `<p>${heading} ${opening[1]}` + additionBody.slice(opening[0].length) : `<p>${heading}</p>` + additionBody;
            attachments.push(...additionAttachments);
        }
    }

    // Trail entries carry no tags: a post's tags are its own blog's, so a reblog's are the reblogger's.
    if (includeTags == "on") {
        if (item.tags != null && item.tags.length > 0) {
            body += "<p>";
            for (const tag of item.tags) {
                body += `<a href="https://www.tumblr.com/tagged/${encodeURIComponent(tag)}">#${tag}</a> `;
            }
            body += "</p>";
        }
    }

    const post = Item.createWithUriDate(contentUrl, date);
    post.body = body;
    if (identity != null) {
        post.author = identity;
    }
    if (attachments.length != 0) {
        post.attachments = attachments;
    }
    if (annotation != null) {
        post.annotations = [annotation];
    }
	
    post.metadata = {
        id: item.id_string,
        reblog_key: item.reblog_key,
        blog_name: item.blog_name,
        original_id: originalId,
        original_blog_name: originalBlogName
    };

    if (item.community == null) { // community posts can't be liked or reblogged
        if (!isReblogged) {
            post.actions.add("reblog");
        }
        post.actions.add(isLiked ? "unlike" : "like");
    }
    // The dashboard's `notes` are the latest 50 or so, so a reply among them is certain, but none there can still mean
    // older replies: the plain icon says "none seen", not "none".
    const hasReplies = (item.notes ?? []).some((note) => note.type == "reply");
    post.actions.add(hasReplies ? "repliesSeen" : "replies");

    return post;
}

// Pick the best thumbnail to use based on a max pixel size. Don't use the `poster` - they aren't animated.
function thumbnailUrlForImage(media) {
    const targetPixels = 1024;
    const smaller = media.slice(1).filter((m) => m != null && m.url != null)
        .sort((a, b) => Math.max(a.width, a.height) - Math.max(b.width, b.height));
    if (smaller.length === 0) {
        return null; // only the original size was offered — no separate thumbnail
    }
    const pick = smaller.find((m) => Math.max(m.width, m.height) >= targetPixels) ?? smaller[smaller.length - 1];
    return pick.url;
}

function processContentBlocks(contentBlocks, contentLayouts) {
    let body = "";
    let attachments = [];

    let blockIndex = 0;
    for (const contentBlock of contentBlocks) {
        switch (contentBlock.type) {
        case "text":
            let text = contentBlock.text;
            let textFormats = contentBlock.formatting;
            if (textFormats != null && textFormats.length > 0) {
                let formattedText = formatText(text, textFormats);
                text = formattedText;
            }
			
            let askLayout = contentLayouts.find(({ type }) => type === "ask");
            if (askLayout != null && askLayout.blocks.indexOf(blockIndex) != -1) {
                // text is an ask, style it with a blockquote
                let asker = "Anonymous";
                if (askLayout?.attribution?.blog?.name != null) {
                    asker = askLayout.attribution.blog.name;
                }
                body += `<blockquote><p><strong>${asker}</strong> asked:</p><p>${text}</p></blockquote>`;
            }
            else {
                body += `<p>${text}</p>`;
            }
            break;
        case "image":
            if (contentBlock.media != null && contentBlock.media.length > 0) {
                const mediaProperties = contentBlock.media[0];

                const attachment = MediaAttachment.createWithUrl(mediaProperties.url);
                if (contentBlock.alt_text != null) {
                    attachment.text = contentBlock.alt_text;
                }
                attachment.mediaType = "image";
                attachment.aspectSize = {width: mediaProperties.width, height: mediaProperties.height};
                const thumbnailUrl = thumbnailUrlForImage(contentBlock.media);
                if (thumbnailUrl != null) {
                    attachment.thumbnail = thumbnailUrl;
                }
                attachments.push(attachment);

                // Also inline, where Tumblr places it: the timeline drops <img> from the text and shows the attachment,
                // and the detail view shows the <img> in place and skips the attachment whose URL matches it.
                const size = mediaProperties.width != null && mediaProperties.height != null ? ` width="${mediaProperties.width}" height="${mediaProperties.height}"` : "";
                const alt = contentBlock.alt_text != null ? ` alt="${escapeHTML(contentBlock.alt_text)}"` : "";
                body += `<img src="${escapeHTML(mediaProperties.url)}"${size}${alt}>`;
            }
            break;
        case "link":
            if (contentBlock.url != null) {
                let attachment = LinkAttachment.createWithUrl(contentBlock.url);
                if (contentBlock.title != null && contentBlock.title.length > 0) {
                    attachment.title = contentBlock.title;
                }
                if (contentBlock.description != null && contentBlock.description.length > 0) {
                    attachment.subtitle = contentBlock.description;
                }
                if (contentBlock.author != null && contentBlock.author.length > 0) {
                    attachment.authorName = contentBlock.author;
                }
                if (contentBlock.poster != null && contentBlock.poster.length > 0) {
                    let poster = contentBlock.poster[0];
                    if (poster.url != null) {
                        attachment.image = poster.url;
                    }
                    if (poster.width != null && poster.height != null) {
                        attachment.aspectSize = {width : poster.width, height: poster.height};
                    }
                }
                attachments.push(attachment);
            }
            break;
        case "audio":
            if (contentBlock.media != null) {
                const mediaProperties = contentBlock.media;
                const posterProperties = contentBlock.poster;
				
                const attachment = MediaAttachment.createWithUrl(mediaProperties.url);
                if (contentBlock.title != null) {
                    attachment.text = contentBlock.title;
                }
                attachment.mediaType = "audio";
                attachment.aspectSize = {width: mediaProperties.width, height: mediaProperties.height};
                if (posterProperties != null && posterProperties.length > 0) {
                    attachment.thumbnail = posterProperties[0].url;
                }
                attachments.push(attachment);
            }
            else if (contentBlock.embed_html != null) {
                body += `<p>${contentBlock.embed_html}</p>`;
            }
            else if (contentBlock.url != null) {
                body += `<p><a href="${contentBlock.url}">${contentBlock.url}</a>`;
            }
            break;
        case "video":
            if (contentBlock.media != null) {
                const mediaProperties = contentBlock.media;
                const posterProperties = contentBlock.poster;
				
                const attachment = MediaAttachment.createWithUrl(mediaProperties.url);
                attachment.mediaType = "video";
                attachment.aspectSize = {width: mediaProperties.width, height: mediaProperties.height};
                if (posterProperties != null && posterProperties.length > 0) {
                    attachment.thumbnail = posterProperties[0].url;
                }
                attachments.push(attachment);
            }
            else if (contentBlock.embed_html != null) {
                if (contentBlock.provider == "youtube" && contentBlock.url != null) {
                    let attachment = LinkAttachment.createWithUrl(contentBlock.url);
                    attachments.push(attachment);
                }
                body += `<p>${contentBlock.embed_html}</p>`;
            }
            else if (contentBlock.url != null) {
                body += `<p><a href="${contentBlock.url}">${contentBlock.url}</a>`;
            }
            break;
        case "poll":
            body += `<p>${contentBlock.question}</p>`;
            body += "<p>";
            body += "<ul>";
            for (const answer of contentBlock.answers) {
                body += `<li>${answer.answer_text}</li>`;
            }
            body += "</ul>";
            body += "</p>";
            break;
// 		case "paywall":
// 			break;
    default:
        body += `<p>Cannot display ${contentBlock.type} content.</p>`;
    }
		
    blockIndex += 1;
    }
	
    return [body, attachments];
}

function escapeHTML(text) {
    return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function formatText(text, textFormats) {
    let index = -1;
    let codeUnits = Array.from(text);
    let codePoints = codeUnits.map((codeUnit) => codeUnit.codePointAt());

    textFormats.sort((a, b) => a.start - b.start); // items are captured in start order, but are not guaranteed to be from API

    let range = [0, text.length];
    let result = breakText(range);
    applyItems(result.items, 0, codePoints);
    let formattedText = String.fromCodePoint(...codePoints)
    return formattedText;
	
    function breakText(range) {
        index += 1;

        let remainderRange = null;
        let remainderIndex = null;

        let items = [];

        let done = false;
        while (! done) {
            let intersectionRange = intersect(range, formatRange(index));

            if (intersectionRange == null) {
                // no more intersections at this level, send items and remainder up a level
                done = true;
            }
            else {
                // if there is a partial intersection, the remainder is handled in the previous level
                remainderRange = difference(formatRange(index), range);
                if (remainderRange != null) {
                    remainderIndex = index;
                }

                let captureIndex = index; // the index is global and will advance when calling breakText()
                let result = breakText(intersectionRange);

                let intersectionStart = intersectionRange[0];
                let intersectionEnd = intersectionRange[1];

                // get the original code points and apply item results from breakText()
                let original = codePoints.slice(intersectionStart, intersectionEnd);
                applyItems(result.items, intersectionStart, original);

                let captureRange = formatRange(captureIndex);
                let capturePrefix = formatPrefix(captureIndex);
                let captureSuffix = formatSuffix(captureIndex);

                let replacement = [...capturePrefix, ...original, ...captureSuffix];

                item = { start: captureRange[0], length: captureRange[1] - captureRange[0], replacement: replacement};
                items.push(item);

                if (result.remainderRange != null) {
                    let remainderRange = result.remainderRange;
                    let remainderIndex = result.remainderIndex;
                    let type = formatType(remainderIndex);
                    let prefix = formatPrefix(remainderIndex);
                    let suffix = formatSuffix(remainderIndex);
                    let slice = codePoints.slice(remainderRange[0], remainderRange[1]);
                    let replacement = [...prefix, ...slice, ...suffix];
                    item = { start: remainderRange[0], length: remainderRange[1] - remainderRange[0], replacement: replacement};
                    items.push(item);
                }
            }
        }

        return {items: items, remainderRange: remainderRange, remainderIndex: remainderIndex}
    }

    function applyItems(items, offset, string) {
        if (items.length > 0) {
            let substitutions = items.reverse();
            for (const substitution of substitutions) {
                let start = substitution.start;
                let length = substitution.length;
                string.splice(start - offset, length, ...substitution.replacement)
            }
        }
        return string;
    }
	
    function formatRange(index) {
        if (index < textFormats.length) {
            return [textFormats[index].start, textFormats[index].end];
        }
        return null;
    }
	
    function formatType(index) {
        if (index < textFormats.length) {
            return textFormats[index].type;
        }
        return null;
    }
	
    /*
		The following format types and parameters are supported:
		
		{type: "bold", start: 22, end: 26}, 
		{type: "italic", start: 28, end: 34},
		{type: "link", start: 79, end: 83, url: "https://example.com/"}
		{type: "small", start: 95, end: 100},
		{type: "strikethrough", start: 112, end: 119}
		{type: "mention", start: 22, end: 36, blog: {name: "flork-of-cows", url: "https://flork-of-cows.tumblr.com/", uuid: "t:jfn3ONc8OeKjq8QfLYcR3A"}}
		
		Code points are precomputed with: Array.from("</b>").map((codeUnit) => codeUnit.codePointAt())
	*/
	
    function formatPrefix(index) {
        if (index < textFormats.length) {
            switch (textFormats[index].type) {
                case "bold":
                    return [60,98,62]; // <b>;
                    break;
                case "italic":
                    return [60,105,62]; // <i>;
                    break;
                case "link":
                    if (textFormats[index].url != null) {
                        let start = [60,97,32,104,114,101,102,61,34]; // <a href="
                        let urlCodePoints = Array.from(textFormats[index].url).map((codeUnit) => codeUnit.codePointAt());
                        let end = [34,62]; // ">
                        return [...start, ...urlCodePoints, ...end];
                    }
                    return [];
                    break;
                case "small":
                    return [60,115,109,97,108,108,62]; // <small>;
                    break;
                case "strikethrough":
                    return [60,115,62]; // <s>;
                    break;
                case "mention":
                    if (textFormats[index].blog != null && textFormats[index].blog.url != null) {
                        let start = [60,97,32,104,114,101,102,61,34]; // <a href="
                        let urlCodePoints = Array.from(textFormats[index].blog.url).map((codeUnit) => codeUnit.codePointAt());
                        let end = [34,62]; // ">
                        return [...start, ...urlCodePoints, ...end];
                    }
                    return [];
                    break;
                default:
                    return [];
                    break;
            }
        }
        return null;
    }
	
    function formatSuffix(index) {
        if (index < textFormats.length) {
            switch (textFormats[index].type) {
                case "bold":
                    return [60,47,98,62]; // </b>
                    break;
                case "italic":
                    return [60,47,105,62]; // </i>
                    break;
                case "link":
                    if (textFormats[index].url != null) {
                        return [60,47,97,62]; // </a>
                    }
                    return [];
                    break;
                    break;
                case "small":
                    return [60,47,115,109,97,108,108,62]; // </small>;
                case "strikethrough":
                    return [60,47,115,62]; // </s>;
                case "mention":
                    if (textFormats[index].blog != null && textFormats[index].blog.url != null) {
                        return [60,47,97,62]; // </a>
                    }
                    return [];
                    break;
                default:
                    return [];
                    break;
            }
        }
        return null;
    }
} // formatText

// derived from: https://scicomp.stackexchange.com/a/26260
function intersect(a, b) {
    if (a == null || b == null) {
        return null;
    }

    aStart = a[0];
    aEnd = a[1];
    bStart = b[0];
    bEnd = b[1];

    if (bStart > aEnd || aStart > bEnd) {
        return null;
    }
    let oStart = Math.max(aStart, bStart);
    let oEnd = Math.min(aEnd, bEnd);
    if (oStart == oEnd) {
        return null;
    }
    return [oStart, oEnd]
}

// derived from: https://stackoverflow.com/a/26342664/132867
function difference(a, b) {
    if (a == null || b == null) {
        return null;
    }

    aStart = a[0];
    aEnd = a[1];
    bStart = b[0];
    bEnd = b[1];

    if (aStart < bStart) {
        let oStart = aStart;
        let oEnd = Math.min(aEnd, bStart);
        return [oStart, oEnd];
    }
    if (aEnd > bEnd || aStart > bEnd) {
        let oStart = Math.max(aStart, bEnd);
        let oEnd = aEnd;
        return [oStart, oEnd];
    }
    return null;
}
