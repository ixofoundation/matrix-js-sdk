import { M_TOPIC } from "../../src/@types/topic";
import { makeTopicContent, parseTopicContent } from "../../src/content-helpers";

describe("Topic content helpers", () => {
    describe("makeTopicContent()", () => {
        it("creates fully defined event content without html", () => {
            expect(makeTopicContent("pizza")).toEqual({
                topic: "pizza",
                [M_TOPIC.name]: {
                    "m.text": [
                        {
                            body: "pizza",
                            mimetype: "text/plain",
                        },
                    ],
                },
            });
        });

        it("creates fully defined event content with html", () => {
            expect(makeTopicContent("pizza", "<b>pizza</b>")).toEqual({
                topic: "pizza",
                [M_TOPIC.name]: {
                    "m.text": [
                        {
                            body: "<b>pizza</b>",
                            mimetype: "text/html",
                        },
                        {
                            body: "pizza",
                            mimetype: "text/plain",
                        },
                    ],
                },
            });
        });

        it("creates an empty event when the topic is falsey", () => {
            expect(makeTopicContent(undefined)).toEqual({
                topic: undefined,
                [M_TOPIC.name]: { "m.text": [] },
            });
            expect(makeTopicContent(null)).toEqual({
                topic: null,
                [M_TOPIC.name]: { "m.text": [] },
            });
        });
    });

    describe("parseTopicContent()", () => {
        it("parses event content with plain text topic without mimetype", () => {
            expect(
                parseTopicContent({
                    topic: "pizza",
                    [M_TOPIC.name]: {
                        "m.text": [
                            {
                                body: "pizza",
                            },
                        ],
                    },
                }),
            ).toEqual({
                text: "pizza",
            });
        });

        it("parses event content with plain text topic", () => {
            expect(
                parseTopicContent({
                    topic: "pizza",
                    [M_TOPIC.name]: {
                        "m.text": [
                            {
                                body: "pizza",
                                mimetype: "text/plain",
                            },
                        ],
                    },
                }),
            ).toEqual({
                text: "pizza",
            });
        });

        it("parses event content with html topic", () => {
            expect(
                parseTopicContent({
                    topic: "pizza",
                    [M_TOPIC.name]: {
                        "m.text": [
                            {
                                body: "<b>pizza</b>",
                                mimetype: "text/html",
                            },
                        ],
                    },
                }),
            ).toEqual({
                text: "pizza",
                html: "<b>pizza</b>",
            });
        });

        it("parses legacy event content", () => {
            expect(
                parseTopicContent({
                    topic: "pizza",
                }),
            ).toEqual({
                text: "pizza",
            });
        });

        // TODO delete this test and re-enable the next one after support for the invalid form is removed
        //      https://github.com/matrix-org/matrix-js-sdk/pull/4984#pullrequestreview-3174251065
        it("parses malformed event content with html topic", () => {
            expect(
                parseTopicContent({
                    "topic": "pizza",
                    "m.topic": [
                        {
                            body: "<b>pizza</b>",
                            mimetype: "text/html",
                        },
                    ] as any,
                }),
            ).toEqual({
                text: "pizza",
                html: "<b>pizza</b>",
            });
        });
        it.skip("uses legacy event content when new topic key is invalid", () => {
            expect(
                parseTopicContent({
                    "topic": "pizza",
                    "m.topic": [
                        {
                            body: "<b>pizza</b>",
                            mimetype: "text/html",
                        },
                    ] as any,
                }),
            ).toEqual({
                text: "pizza",
            });
        });
    });
});
