// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {types} from '@react-native-documents/picker';
import React, {useMemo} from 'react';
import {defineMessages, type MessageDescriptor, useIntl} from 'react-intl';

import SlideUpPanelItem from '@components/slide_up_panel_item';
import {dismissBottomSheet} from '@screens/navigation';

import type {CompassIconName} from '@components/compass_icon';
import type FilePickerUtil from '@utils/file/file_picker';
import type {ImageSource} from 'expo-image';

const labels = defineMessages({
    takePhoto: {id: 'mobile.edit_profile.take_photo', defaultMessage: 'Take Photo'},
    browsePhotoLibrary: {id: 'mobile.edit_profile.photo_library', defaultMessage: 'Photo Library'},
    browseFiles: {id: 'mobile.edit_profile.browse_files', defaultMessage: 'Browse Files'},
    removeProfilePicture: {id: 'mobile.edit_profile.remove_profile_photo', defaultMessage: 'Remove Photo'},
});

type PanelType = {
    icon: CompassIconName | ImageSource;
    onPress: () => Promise<void> | void;
    testID: string;
    text: MessageDescriptor;
    isDestructive?: boolean;
}

type PanelItemProps = {
    onRemoveProfileImage?: UploadExtractedFile;
    pickerAction: 'takePhoto' | 'browsePhotoLibrary' | 'browseFiles' | 'removeProfilePicture';
    pictureUtils?: FilePickerUtil;
};

const PanelItem = ({pickerAction, pictureUtils, onRemoveProfileImage}: PanelItemProps) => {
    const intl = useIntl();

    const panelTypes: Record<string, PanelType> = useMemo(() => ({
        takePhoto: {
            icon: 'camera-outline',
            onPress: async () => {
                await dismissBottomSheet();
                pictureUtils?.attachFileFromCamera();
            },
            testID: 'attachment.takePhoto',
            text: labels.takePhoto,
        },
        browsePhotoLibrary: {
            icon: 'file-generic-outline',
            onPress: async () => {
                await dismissBottomSheet();
                pictureUtils?.attachFileFromPhotoGallery();
            },
            testID: 'attachment.browsePhotoLibrary',
            text: labels.browsePhotoLibrary,
        },
        browseFiles: {
            icon: 'file-multiple-outline',
            onPress: async () => {
                await dismissBottomSheet();
                pictureUtils?.attachFileFromFiles(types.images);
            },
            testID: 'attachment.browseFiles',
            text: labels.browseFiles,
        },
        removeProfilePicture: {
            icon: 'trash-can-outline',
            onPress: async () => {
                await dismissBottomSheet();
                return onRemoveProfileImage && onRemoveProfileImage();
            },
            testID: 'attachment.removeImage',
            text: labels.removeProfilePicture,
        },
    }), [pictureUtils, onRemoveProfileImage]);

    const item: PanelType = panelTypes[pickerAction];

    return (
        <SlideUpPanelItem
            leftIcon={item.icon}
            onPress={item.onPress}
            testID={item.testID}
            text={intl.formatMessage(item.text)}
            destructive={pickerAction === 'removeProfilePicture'}
        />
    );
};

export default PanelItem;
