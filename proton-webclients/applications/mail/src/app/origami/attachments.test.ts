import { origamiAttachmentHeaders } from './attachments';

describe('origamiAttachmentHeaders', () => {
    it('exposes inline CID images through Proton attachment headers', () => {
        expect(origamiAttachmentHeaders({ inline: true, cid: 'bannerMobile' })).toEqual({
            'content-id': 'bannerMobile',
            'content-disposition': 'inline',
        });
    });

    it('marks nested inline images without a CID as inline', () => {
        expect(origamiAttachmentHeaders({ inline: true, cid: null })).toEqual({
            'content-disposition': 'inline',
        });
    });

    it('keeps ordinary attachments free of a CID header', () => {
        expect(origamiAttachmentHeaders({ inline: false, cid: null })).toEqual({});
    });
});
