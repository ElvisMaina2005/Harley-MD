function createHarleyReplySocket(sock) {
    let active = true;

    const socket = new Proxy(sock, {
        get(target, property) {
            if (property === 'sendMessage') {
                return async (chatId, content, options) => {
                    if (
                        active &&
                        content &&
                        typeof content === 'object' &&
                        typeof content.text === 'string' &&
                        !content.text.includes('\n') &&
                        Object.keys(content).every(key =>
                            ['text', 'contextInfo'].includes(key)
                        ) &&
                        !content.text.includes('HARLEY-MD')
                    ) {
                        content = {
                            ...content,
                            text: `🟣 *HARLEY-MD*\n\n${content.text}`
                        };
                    }

                    return target.sendMessage.call(target, chatId, content, options);
                };
            }

            const value = Reflect.get(target, property, target);
            return typeof value === 'function' ? value.bind(target) : value;
        }
    });

    return {
        socket,
        close() {
            active = false;
        }
    };
}

module.exports = { createHarleyReplySocket };
