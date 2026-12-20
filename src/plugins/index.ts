import { amountField, ecommercePlugin } from '@payloadcms/plugin-ecommerce'
import { defaultCountries } from '@payloadcms/plugin-ecommerce/client/react'
import { formBuilderPlugin } from '@payloadcms/plugin-form-builder'
import { seoPlugin } from '@payloadcms/plugin-seo'
import { GenerateTitle, GenerateURL } from '@payloadcms/plugin-seo/types'
import { FixedToolbarFeature, HeadingFeature, lexicalEditor } from '@payloadcms/richtext-lexical'
import type { PayloadRequest, Plugin } from 'payload'
import { fieldAffectsData } from 'payload/shared'

import { adminOnlyFieldAccess } from '@/access/adminOnlyFieldAccess'
import { adminOrPublishedStatus } from '@/access/adminOrPublishedStatus'
import { customerOnlyFieldAccess } from '@/access/customerOnlyFieldAccess'
import { isAdmin } from '@/access/isAdmin'
import { isDocumentOwner } from '@/access/isDocumentOwner'
import { ProductsCollection } from '@/collections/Products'
import { currenciesConfig } from '@/lib/constants'
import { Page, Product } from '@/payload-types'
import { getServerSideURL } from '@/utilities/getURL'
import { bachsAdapter } from '@/lib/payments/bachs'
import { cloudStoragePlugin } from '@payloadcms/plugin-cloud-storage'
import type { HandleDelete, HandleUpload } from '@payloadcms/plugin-cloud-storage/types'
import { nestedDocsPlugin } from '@payloadcms/plugin-nested-docs'
import { v2 as cloudinary, UploadApiResponse } from 'cloudinary'
import { OrdersCollection } from '@/collections/Orders'

const generateTitle: GenerateTitle<Product | Page> = ({ doc }) => {
  return doc?.title ? `${doc.title} | Payload Ecommerce Template` : 'Payload Ecommerce Template'
}

const generateURL: GenerateURL<Product | Page> = ({ doc }) => {
  const url = getServerSideURL()

  return doc?.slug ? `${url}/${doc.slug}` : url
}

const VIDEO_EXTENSIONS = [
  'mp4',
  'mov',
  'avi',
  'wmv',
  'flv',
  'mkv',
  'webm',
  'm4v',
  'mpeg',
  'mpg',
  '3gp',
]
const RAW_EXTENSIONS = ['pdf', 'zip', 'doc', 'docx', 'xls', 'xlsx', 'csv', 'txt']

function getResourceType(filename: string): 'image' | 'video' | 'raw' {
  const ext = filename.split('.').pop()?.toLowerCase() ?? ''
  if (VIDEO_EXTENSIONS.includes(ext)) return 'video'
  if (RAW_EXTENSIONS.includes(ext)) return 'raw'
  return 'image'
}

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
})

export const cloudinaryAdapter = () => ({
  name: 'cloudinary-adapter',
  async handleUpload({ file }: Parameters<HandleUpload>[0]) {
    try {
      const uploadResult = await new Promise<UploadApiResponse>((resolve, reject) => {
        const uploadStream = cloudinary.uploader.upload_stream(
          {
            resource_type: 'auto',
            public_id: `media/${file.filename.replace(/\.[^/.]+$/, '')}`,
            overwrite: false,
            use_filename: true,
          },
          (error, result) => {
            if (error) return reject(error)
            if (!result) return reject(new Error('No result returned from Cloudinary'))
            resolve(result)
          },
        )
        uploadStream.end(file.buffer)
      })
      file.filename = uploadResult.public_id
      file.mimeType = `${uploadResult.format}`
      file.filesize = uploadResult.bytes
    } catch (err) {
      console.error('Upload Error', err)
    }
  },

  async handleDelete({ filename }: Parameters<HandleDelete>[0]) {
    try {
      const cleanName = filename.replace(/\.[^/.]+$/, '')
      await cloudinary.uploader.destroy(`media/${cleanName}`, {
        resource_type: getResourceType(filename), // <-- match how it was stored
      })
    } catch (error) {
      console.error('Cloudinary Delete Error:', error)
    }
  },

  staticHandler(req: PayloadRequest) {
    if (!req.url) {
      return new Response('Bad request: missing URL', { status: 400 })
    }

    const url = new URL(req.url)
    const filename = url.pathname.split('/').pop()

    if (!filename) {
      return new Response('Filename not found', { status: 404 })
    }

    const resourceType = getResourceType(filename)

    const cloudinaryUrl = cloudinary.url(`media/${filename}`, {
      secure: true,
      resource_type: resourceType, // <-- this was the missing piece
      // image-only transformation — don't apply it to video/raw
      ...(resourceType === 'image' && {
        transformation: [{ quality: 'auto', fetch_format: 'auto' }],
      }),
    })

    return Response.redirect(cloudinaryUrl, 302)
  },
})

export const plugins: Plugin[] = [
  seoPlugin({
    generateTitle,
    generateURL,
  }),
  nestedDocsPlugin({
    collections: ['categories'],
    generateURL: (docs) => docs.reduce((url, doc) => `${url}/${doc.slug}`, ''),
  }),
  formBuilderPlugin({
    fields: {
      payment: false,
    },
    formSubmissionOverrides: {
      access: {
        delete: isAdmin,
        read: isAdmin,
        update: isAdmin,
      },
      admin: {
        group: 'Content',
      },
    },
    formOverrides: {
      access: {
        delete: isAdmin,
        read: isAdmin,
        update: isAdmin,
        create: isAdmin,
      },
      admin: {
        group: 'Content',
      },
      fields: ({ defaultFields }) => {
        return defaultFields.map((field) => {
          if ('name' in field && field.name === 'confirmationMessage') {
            return {
              ...field,
              editor: lexicalEditor({
                features: ({ rootFeatures }) => {
                  return [
                    ...rootFeatures,
                    FixedToolbarFeature(),
                    HeadingFeature({ enabledHeadingSizes: ['h1', 'h2', 'h3', 'h4'] }),
                  ]
                },
              }),
            }
          }
          return field
        })
      },
    },
  }),
  cloudStoragePlugin({
    collections: {
      media: {
        adapter: cloudinaryAdapter,

        disableLocalStorage: true,

        generateFileURL: ({ filename }) => {
          return cloudinary.url(`media/${filename}`, {
            secure: true,
            resource_type: getResourceType(filename), // <-- fix here too
          })
        },
      },
    },
  }),
  ecommercePlugin({
    access: {
      adminOnlyFieldAccess,
      adminOrPublishedStatus,
      customerOnlyFieldAccess,
      isAdmin,
      isDocumentOwner,
    },
    customers: {
      slug: 'users',
    },
    addresses: {
      supportedCountries: [...defaultCountries, { label: 'Nigeria', value: 'NG' }],
    },
    orders: {
      ordersCollectionOverride: OrdersCollection,
    },
    carts: {
      cartsCollectionOverride: ({ defaultCollection }) => ({
        ...defaultCollection,
        fields: [
          ...defaultCollection.fields,
          {
            name: 'activeBachsTransaction',
            type: 'text',
            admin: { hidden: true },
          },
        ],
      }),
    },
    currencies: currenciesConfig,
    payments: {
      paymentMethods: [bachsAdapter()],
    },
    products: {
      productsCollectionOverride: ProductsCollection,
    },
    transactions: {
      transactionsCollectionOverride: ({ defaultCollection }) => ({
        ...defaultCollection,
        fields: [
          ...defaultCollection.fields.map((field) => {
            if (field.type !== 'tabs') return field

            return {
              ...field,
              tabs: field.tabs?.map((tab) => ({
                ...tab,
                fields: (tab.fields || []).map((tabField) => {
                  if (
                    !fieldAffectsData(tabField) ||
                    tabField.name !== 'items' ||
                    tabField.type !== 'array'
                  ) {
                    return tabField
                  }

                  return {
                    ...tabField,
                    fields: [
                      ...(tabField.fields || []),
                      amountField({
                        currenciesConfig,
                        overrides: {
                          name: 'unitPrice',
                          label: 'Unit Price',
                          defaultValue: 0,
                        },
                      }),
                      amountField({
                        currenciesConfig,
                        overrides: {
                          name: 'unitCostPrice',
                          label: 'Unit Cost Price',
                          defaultValue: 0,
                        },
                      }),
                    ],
                  }
                }),
              })),
            }
          }),
          {
            name: 'shippingAddress',
            type: 'group',
            fields: [
              { name: 'title', type: 'text' },
              { name: 'firstName', type: 'text' },
              { name: 'lastName', type: 'text' },
              { name: 'company', type: 'text' },
              { name: 'addressLine1', type: 'text' },
              { name: 'addressLine2', type: 'text' },
              { name: 'city', type: 'text' },
              { name: 'state', type: 'text' },
              { name: 'postalCode', type: 'text' },
              { name: 'country', type: 'text' },
              { name: 'phone', type: 'text' },
            ],
          },
        ],
      }),
    },
  }),
]
