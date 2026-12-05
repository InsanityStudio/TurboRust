/**
 * @fileoverview
 * TurboRust override for scratch-vm/src/engine/variable.js.
 * Keeps scalar and broadcast variables identical to upstream while equipping
 * ListSpecializedVariable with lazy WebAssembly FastListStore backing for
 * numeric lists and transparent JS Array fallback for mixed/string lists.
 */

const uid = require('scratch-vm/src/util/uid');
const xmlEscape = require('scratch-vm/src/util/xml-escape');
const wasmListsModule = require('../editor/gui/turborust-wasm-lists.js');
const wasmLists = wasmListsModule.default || wasmListsModule;

class Variable {
    /**
     * Do not new() this class directly - use Variable.create instead.
     * @param {string | null} id Id of the variable.
     * @param {string} name Name of the variable.
     * @param {string} type Type of the variable, one of '' or 'list'
     * @param {boolean} isCloud Whether the variable is stored in the cloud.
     * @constructor
     */
    constructor (id, name, type, isCloud) {
        /** @type {string} */
        this.id = id || uid();
        this.name = name;
        this.type = type;
        this.isCloud = isCloud;
        switch (this.type) {
        case Variable.SCALAR_TYPE:
            this.value = 0;
            break;
        case Variable.LIST_TYPE:
            if (this._trInitList) {
                this._trInitList();
            } else {
                this.value = [];
            }
            this._monitorUpToDate = false;
            break;
        case Variable.BROADCAST_MESSAGE_TYPE:
            this.value = this.name;
            break;
        default:
            throw new Error(`Invalid variable type: ${this.type}`);
        }
    }

    static create (id, name, type, isCloud) {
        if (type === Variable.LIST_TYPE) {
            // eslint-disable-next-line no-use-before-define
            return new ListSpecializedVariable(id, name, type, isCloud);
        }

        const SpecializedVariable = class extends Variable {};
        return new SpecializedVariable(id, name, type, isCloud);
    }

    static createSibling (original, id, name, type, isCloud) {
        const SpecializedVariable = original.constructor;
        return new SpecializedVariable(id, name, type, isCloud);
    }

    toXML (isLocal) {
        isLocal = (isLocal === true);
        return `<variable type="${this.type}" id="${this.id}" islocal="${isLocal
        }" iscloud="${this.isCloud}">${xmlEscape(this.name)}</variable>`;
    }

    static get SCALAR_TYPE () {
        return ''; // used by compiler
    }

    static get LIST_TYPE () {
        return 'list'; // used by compiler
    }

    static get BROADCAST_MESSAGE_TYPE () {
        return 'broadcast_msg';
    }
}

/**
 * List variable with transparent turborust-wasm FastListStore backing.
 * External reads of `.value` automatically materialize a standard JS Array
 * so monitors, serialization, extensions, and mixed-type projects remain 100% compatible.
 */
class ListSpecializedVariable extends Variable {
    _trInitList () {
        wasmLists.attachList(this);
    }

    get value () {
        return wasmLists.getListValueForExternal(this);
    }

    set value (newValue) {
        wasmLists.setListValue(this, newValue);
    }
}

module.exports = Variable;
