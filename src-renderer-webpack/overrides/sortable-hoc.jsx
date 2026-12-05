import bindAll from 'lodash.bindall';
import PropTypes from 'prop-types';
import React from 'react';
import {connect} from 'react-redux';
import {indexForPositionOnList} from 'scratch-gui/src/lib/drag-utils';

const EMPTY_ORDERING = [];

const SortableHOC = function (WrappedComponent) {
    class SortableWrapper extends React.Component {
        constructor (props) {
            super(props);
            bindAll(this, [
                'setRef',
                'setVirtualMetrics',
                'handleAddSortable',
                'handleRemoveSortable'
            ]);

            this.sortableRefs = [];
            this.boxes = null;
            this.ref = null;
            this.containerBox = null;
            this.virtualMetricsGetter = null;
            this.virtualListRect = null;
        }

        componentWillReceiveProps (newProps) {
            if (newProps.dragInfo.dragging && !this.props.dragInfo.dragging) {
                if (!this.ref) {
                    throw new Error('The containerRef must be assigned to the sortable area');
                }
                this.containerBox = this.ref.getBoundingClientRect();

                const virtualInfo = this.virtualMetricsGetter ? this.virtualMetricsGetter() : null;
                if (virtualInfo && virtualInfo.enabled && virtualInfo.listEl) {
                    this.boxes = null;
                    this.virtualListRect = virtualInfo.listEl.getBoundingClientRect();
                } else {
                    this.virtualListRect = null;
                    // Drag just started, snapshot the sorted bounding boxes for sortables.
                    this.boxes = this.sortableRefs
                        .map(el => el && el.getBoundingClientRect())
                        .filter(Boolean);
                    this.boxes.sort((a, b) => { // Sort top-to-bottom, left-to-right (in LTR) / right-to-left (in RTL).
                        if (a.top === b.top) return (a.left - b.left) * (this.props.isRtl ? -1 : 1);
                        return a.top - b.top;
                    });
                }
            } else if (!newProps.dragInfo.dragging && this.props.dragInfo.dragging) {
                const newIndex = this.getMouseOverIndex();
                if (newIndex !== null) {
                    this.props.onDrop(Object.assign({}, this.props.dragInfo, {newIndex}));
                }
                this.virtualListRect = null;
            }
        }

        setVirtualMetrics (getter) {
            this.virtualMetricsGetter = getter;
        }

        handleAddSortable (node) {
            if (node) {
                this.sortableRefs.push(node);
            }
        }

        handleRemoveSortable (node) {
            const index = this.sortableRefs.indexOf(node);
            if (index !== -1) {
                this.sortableRefs = this.sortableRefs.slice(0, index)
                    .concat(this.sortableRefs.slice(index + 1));
            }
        }

        getOrdering (items, draggingIndex, newIndex, isRelevantDrag) {
            if (!isRelevantDrag) {
                return EMPTY_ORDERING;
            }
            const len = items.length;
            const ordering = new Array(len);
            for (let i = 0; i < len; i++) {
                ordering[i] = i;
            }
            const isNumber = v => typeof v === 'number' && !isNaN(v);
            if (isNumber(draggingIndex) && isNumber(newIndex)) {
                ordering.splice(draggingIndex, 1);
                ordering.splice(newIndex, 0, draggingIndex);
            }
            return ordering;
        }

        getMouseOverIndex () {
            let mouseOverIndex = null;
            if (this.props.dragInfo.currentOffset && this.containerBox) {
                const {x, y} = this.props.dragInfo.currentOffset;
                const {top, left, bottom, right} = this.containerBox;
                if (x >= left && x <= right && y >= top && y <= bottom) {
                    const virtualInfo = this.virtualMetricsGetter ? this.virtualMetricsGetter() : null;
                    if (virtualInfo && virtualInfo.enabled && virtualInfo.listEl && this.virtualListRect) {
                        const count = this.props.items.length;
                        if (count === 0) {
                            mouseOverIndex = 0;
                        } else {
                            const relY = (y - this.virtualListRect.top) + virtualInfo.listEl.scrollTop;
                            const idx = Math.floor(relY / virtualInfo.itemStride);
                            mouseOverIndex = Math.max(0, Math.min(count - 1, idx));
                        }
                    } else if (!this.boxes || this.boxes.length === 0) {
                        mouseOverIndex = 0;
                    } else {
                        mouseOverIndex = indexForPositionOnList(
                            this.props.dragInfo.currentOffset, this.boxes, this.props.isRtl);
                    }
                }
            }
            return mouseOverIndex;
        }

        setRef (el) {
            this.ref = el;
        }

        render () {
            const {dragInfo: {dragging, index: dragIndex, dragType}, items} = this.props;
            const isRelevantDrag = Boolean(dragging && dragType === this.props.dragType);
            const mouseOverIndex = dragging ? this.getMouseOverIndex() : null;
            const ordering = this.getOrdering(items, dragIndex, mouseOverIndex, isRelevantDrag);
            return (
                <WrappedComponent
                    containerRef={this.setRef}
                    draggingIndex={dragIndex}
                    draggingType={dragType}
                    mouseOverIndex={mouseOverIndex}
                    ordering={ordering}
                    onAddSortable={this.handleAddSortable}
                    onRemoveSortable={this.handleRemoveSortable}
                    onRegisterVirtualMetrics={this.setVirtualMetrics}
                    {...this.props}
                />
            );
        }
    }

    SortableWrapper.propTypes = {
        dragInfo: PropTypes.shape({
            currentOffset: PropTypes.shape({
                x: PropTypes.number,
                y: PropTypes.number
            }),
            dragType: PropTypes.string,
            dragging: PropTypes.bool,
            index: PropTypes.number
        }),
        dragType: PropTypes.string,
        items: PropTypes.arrayOf(PropTypes.shape({
            url: PropTypes.string,
            name: PropTypes.any
        })),
        onClose: PropTypes.func,
        onDrop: PropTypes.func,
        isRtl: PropTypes.bool
    };

    const mapStateToProps = state => ({
        dragInfo: state.scratchGui.assetDrag,
        isRtl: state.locales.isRtl
    });

    const mapDispatchToProps = () => ({});

    return connect(
        mapStateToProps,
        mapDispatchToProps
    )(SortableWrapper);
};

export default SortableHOC;
